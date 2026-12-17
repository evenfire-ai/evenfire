/**
 * Whatever a Host approval save changes, the stored summary is valid JSON
 * within the trace cap and keeps the old and new of every changed field that
 * decides whether a person is asked, who, or through which channel. The
 * changes are built by the real producer (`buildHostApprovalChange`) from
 * approval blocks the CRD accepts.
 */
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  CHANNEL_FIELDS,
  CHANNEL_TYPES,
  DECISION_FIELDS,
  DEFAULT_POLICIES,
  FIELD_ENUMS,
  MAX_APPROVAL_CHANGE_SUMMARY_LENGTH,
  buildHostApprovalChange,
  serializeApprovalChangeSummary,
} from '../src/services/hostApprovalAudit.js'
import { MCP_HOST_NATIVE_TOOL_NAMES } from '../src/services/mcpHostNativeToolNames.js'

// Approver lists are sliced from shared pools so a run with 10^6 approvers per
// channel does not build millions of strings each time.
const MAX_APPROVERS = 1_000_000
const pool = (side: string): string[] =>
  Array.from({ length: MAX_APPROVERS }, (_, i) => `${side}-${i}@example.test`)
const OLD_POOL = pool('old')
const NEW_POOL = pool('new')

// Large lists are rare: the producer compares every approver, so a list of
// 10^6 costs about a second. Their only effect on the summary is the number of
// digits in the counts, which 999 and 10^4 already exercise.
const approverCount = fc.oneof(
  { arbitrary: fc.integer({ min: 0, max: 20 }), weight: 40 },
  { arbitrary: fc.constantFrom(999, 10_000), weight: 6 },
  { arbitrary: fc.constant(100_000), weight: 1 },
  { arbitrary: fc.constant(MAX_APPROVERS), weight: 1 }
)

const model = fc.string({
  unit: fc.constantFrom('a', 'Z', '-', '\u0085', '\u0086', ' ', '‮', '⁦'),
  maxLength: 256,
})

const optional = <T>(arbitrary: fc.Arbitrary<T>) => fc.option(arbitrary, { nil: undefined })

const channel = fc.record({
  enabled: optional(fc.boolean()),
  allowModeChange: optional(fc.boolean()),
  approvers: approverCount,
})

const side = fc.record({
  present: fc.boolean(),
  modeCeiling: optional(fc.constantFrom(...FIELD_ENUMS.modeCeiling)),
  defaultPolicy: optional(fc.constantFrom(...DEFAULT_POLICIES)),
  shellClassifierModel: optional(model),
  channels: fc.tuple(channel, channel, channel, channel),
  natives: fc.oneof(
    { arbitrary: fc.constant<string[]>([...MCP_HOST_NATIVE_TOOL_NAMES]), weight: 2 },
    { arbitrary: fc.subarray([...MCP_HOST_NATIVE_TOOL_NAMES]), weight: 3 }
  ),
  nativeValue: fc.boolean(),
  others: fc.integer({ min: 0, max: 200 }),
  otherValue: fc.boolean(),
})

type Side = typeof side extends fc.Arbitrary<infer T> ? T : never

// Independent sides rarely change every native and every field at once, which
// is what overflows tiers 1 and 2. This pair starts from that near-worst save
// (tight to loose, every native flipped) and leaves a random set of decision
// fields unchanged.
// Counts of several digits are what push it past tier 2, so they dominate here.
const largeApproverCount = fc.oneof(
  { arbitrary: approverCount, weight: 1 },
  { arbitrary: fc.integer({ min: 100, max: 9_999 }), weight: 3 }
)
const nearWorstPair: fc.Arbitrary<[Side, Side]> = fc
  .record({
    modelBefore: optional(model),
    modelAfter: optional(model),
    approversBefore: fc.tuple(
      largeApproverCount,
      largeApproverCount,
      largeApproverCount,
      largeApproverCount
    ),
    approversAfter: fc.tuple(
      largeApproverCount,
      largeApproverCount,
      largeApproverCount,
      largeApproverCount
    ),
    unchanged: fc.oneof(
      { arbitrary: fc.constant([] as string[]), weight: 4 },
      { arbitrary: fc.subarray([...DECISION_FIELDS]), weight: 1 }
    ),
    others: fc.integer({ min: 0, max: 200 }),
  })
  .map(({ modelBefore, modelAfter, approversBefore, approversAfter, unchanged, others }) => {
    const pick = <T>(field: string, tight: T, loose: T): [T, T] =>
      unchanged.includes(field) ? [tight, tight] : [tight, loose]
    const [ceilingBefore, ceilingAfter] = pick('modeCeiling', 'manual', 'allow_all')
    const [policyBefore, policyAfter] = pick('defaultPolicy', 'cli_only', 'designated_approvers')
    const channels = (after: boolean, counts: number[]) =>
      CHANNEL_TYPES.map((type, index) => {
        const [enabledBefore, enabledAfter] = pick(`channels.${type}.enabled`, false, true)
        const [modeBefore, modeAfter] = pick(`channels.${type}.allowModeChange`, false, true)
        return {
          enabled: after ? enabledAfter : enabledBefore,
          allowModeChange: after ? modeAfter : modeBefore,
          approvers: counts[index],
        }
      }) as Side['channels']
    const base = {
      present: true,
      natives: [...MCP_HOST_NATIVE_TOOL_NAMES],
      others,
    }
    return [
      {
        ...base,
        modeCeiling: ceilingBefore,
        defaultPolicy: policyBefore,
        shellClassifierModel: modelBefore,
        channels: channels(false, approversBefore),
        nativeValue: true,
        otherValue: true,
      },
      {
        ...base,
        modeCeiling: ceilingAfter,
        defaultPolicy: policyAfter,
        shellClassifierModel: modelAfter,
        channels: channels(true, approversAfter),
        nativeValue: false,
        otherValue: false,
      },
    ]
  })

const changePair = fc.oneof(
  { arbitrary: fc.tuple(side, side), weight: 1 },
  { arbitrary: nearWorstPair, weight: 3 }
)

function approvalBlock(input: Side, approverPool: string[]): Record<string, unknown> | undefined {
  if (!input.present) return undefined
  const block: Record<string, unknown> = {}
  if (input.modeCeiling !== undefined) block.modeCeiling = input.modeCeiling
  if (input.defaultPolicy !== undefined) block.defaultPolicy = input.defaultPolicy
  if (input.shellClassifierModel !== undefined)
    block.shellClassifierModel = input.shellClassifierModel
  block.channels = Object.fromEntries(
    CHANNEL_TYPES.map((type, index) => {
      const entry = input.channels[index]
      const value: Record<string, unknown> = { approvers: approverPool.slice(0, entry.approvers) }
      for (const field of CHANNEL_FIELDS) {
        if (entry[field] !== undefined) value[field] = entry[field]
      }
      return [type, value]
    })
  )
  block.tools = {
    ...Object.fromEntries(input.natives.map(name => [name, input.nativeValue])),
    ...Object.fromEntries(
      Array.from({ length: input.others }, (_, i) => [
        `other_tool_${String(i).padStart(3, '0')}`,
        input.otherValue,
      ])
    ),
  }
  return block
}

describe('serializeApprovalChangeSummary (property)', () => {
  it('always fits, parses, and keeps every changed decision field', () => {
    let shortened = 0
    fc.assert(
      fc.property(changePair, ([beforeSide, afterSide]) => {
        const change = buildHostApprovalChange({
          before: approvalBlock(beforeSide, OLD_POOL),
          after: approvalBlock(afterSide, NEW_POOL),
        })
        if (change === null) return
        const text = serializeApprovalChangeSummary(change)
        expect(text.length).toBeLessThanOrEqual(MAX_APPROVAL_CHANGE_SUMMARY_LENGTH)
        const parsed = JSON.parse(text) as {
          truncated?: boolean
          fields?: Record<string, unknown>
        }
        if (parsed.truncated) shortened += 1
        for (const key of DECISION_FIELDS) {
          if (!Object.hasOwn(change.fields, key)) continue
          expect(parsed.fields?.[key]).toEqual(change.fields[key])
        }
      }),
      { numRuns: 300 }
    )
    // Liveness witness: the property, and the 1913-M06-L1 check that
    // changed channel fields survive shortening, only bite on counts-only
    // summaries, which the near-worst pairs produce. `shortened` varies from
    // run to run, so the floor stays low; without near-worst pairs it is 0.
    expect(shortened).toBeGreaterThan(2)
  }, 120_000)
})

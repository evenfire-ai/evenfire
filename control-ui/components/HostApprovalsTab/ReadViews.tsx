'use client'

import React from 'react'
import { effectiveApproval } from '@lib/approvalEffective'
import { neverAskTools, skipOverrides } from '@lib/approvalToolCatalog'
import {
  CLUSTER_DEFAULT_SKIP_TEXT,
  NO_SKIP_TEXT,
  RESULT_CHANNEL_LABELS,
  RESULT_LABEL,
  manualDescription,
  neverAskSummary,
} from './constants'
import { RESULT_CHANNELS, resultLineOf } from './resultLines'
import type { ReadRowProps, ResultRowProps } from './types'

/** Every tool chat registers that runs without a card (mcp-host's producer fixture). */
const NEVER_ASK_TOOLS = neverAskTools()

/**
 * Manual's full description for an agent's block: its Skip list, or on an
 * agent with no approval settings of its own the cluster default's, which
 * the page cannot show.
 */
export function manualDescriptionOf(
  block: Record<string, unknown> | undefined,
  inheriting: boolean
): string {
  if (inheriting) return manualDescription(CLUSTER_DEFAULT_SKIP_TEXT)
  return manualDescription(skipOverrides(effectiveApproval(block).tools).join(', ') || NO_SKIP_TEXT)
}

/** One row of a read view: a label, its value, and notes under the value. */
export function ReadRow({ label, value, notes = [], children }: ReadRowProps) {
  return (
    <div className="cu-host-approvals-tab__row">
      <dt className="cu-host-approvals-tab__label">{label}</dt>
      <dd className="cu-host-approvals-tab__detail">
        <span className="cu-host-approvals-tab__value">{value}</span>
        {notes.map(note => (
          <p className="cu-host-approvals-tab__note" key={note}>
            {note}
          </p>
        ))}
        {children}
      </dd>
    </div>
  )
}

/**
 * "Tools that never ask (N)": a disclosure, closed until opened, of every tool
 * with its conditions: about 50 tools do not read well inline. The card's
 * Highest mode row shows it wherever a chat runs at Manual, and so does the
 * off switch's result.
 */
export function NeverAskList() {
  return (
    <details className="cu-advanced-details cu-host-approvals-tab__never-ask">
      <summary>{neverAskSummary(NEVER_ASK_TOOLS.length)}</summary>
      <ul className="cu-host-approvals-tab__tools">
        {NEVER_ASK_TOOLS.map(tool => (
          <li key={tool.name}>
            <code className="cu-host-approvals-tab__tool">{tool.name}</code>
            {tool.conditions ? (
              <span className="cu-host-approvals-tab__tool-conditions">{tool.conditions}</span>
            ) : null}
          </li>
        ))}
      </ul>
    </details>
  )
}

/**
 * The card's Result row: one line per chat type, from `resultLineOf`, in the
 * order of `RESULT_CHANNELS`. The read view gives it the base's block, and
 * each line's notes; the edit view gives it the draft's block, so the lines
 * follow every change of the draft.
 */
export function ResultRow({ block, policyFromClusterDefault, notesOf }: ResultRowProps) {
  return (
    <div className="cu-host-approvals-tab__row">
      <dt className="cu-host-approvals-tab__label">{RESULT_LABEL}</dt>
      <dd className="cu-host-approvals-tab__detail">
        <dl className="cu-host-approvals-tab__rows cu-host-approvals-tab__card-result">
          {RESULT_CHANNELS.map(channel => (
            <ReadRow
              key={channel}
              label={RESULT_CHANNEL_LABELS[channel]}
              notes={notesOf?.(channel)}
              value={resultLineOf(block, channel, { policyFromClusterDefault }).text}
            />
          ))}
        </dl>
      </dd>
    </div>
  )
}

'use client'

import React from 'react'
import { neverAskTools } from '@lib/approvalToolCatalog'
import { neverAskSummary } from './constants'
import type { ReadRowProps } from './types'

/** Every tool chat registers that runs without a card (mcp-host's producer fixture). */
const NEVER_ASK_TOOLS = neverAskTools()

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

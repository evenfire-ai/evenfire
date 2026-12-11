'use client'

import React, { useId } from 'react'
import { CLUSTER_DEFAULT_TEXT } from '@components/HostApprovalSection/constants'
import type { ApprovalCeiling } from '@components/HostApprovalSection/types'
import type { HostResource } from '@lib/api'
import { type EffectiveApproval, approvalBlockOf, effectiveApproval } from '@lib/approvalEffective'
import { neverAskTools, skipOverrides } from '@lib/approvalToolCatalog'
import { getProviderDisplayLabel } from '@lib/llm'
import {
  ALLOW_ALL_DESCRIPTION,
  APPROVAL_MODES_TITLE,
  APPROVERS_LABEL,
  AUTO_DESCRIPTION,
  CEILING_NOT_SET_NOTE,
  CEILING_NOT_SET_TEXT,
  CHANNELS_ENABLED_LABEL,
  CHANNEL_APPROVAL_ROWS_NOTE,
  CHANNEL_LABELS,
  CHANNEL_ORDER,
  CHANNEL_SETTINGS_NOTE,
  CHANNEL_SWITCHES_LABEL,
  CLUSTER_DEFAULT_SKIP_TEXT,
  DESKTOP_SWITCH_TEXT,
  EMAIL_APPROVER_NOTE,
  FIXED_CHANNEL_ALLOW_ALL_DESCRIPTION,
  HIGHEST_MODE_LABEL,
  JUDGE_DEFAULT_MODEL,
  JUDGE_LABEL,
  JUDGE_NOTE,
  MODE_LABELS,
  NO_APPROVERS_TEXT,
  NO_SKIP_TEXT,
  POLICY_LABEL,
  WHO_CAN_RAISE_TITLE,
  approvalsAllowedText,
  manualDescription,
  neverAskSummary,
  onOff,
  policyText,
} from './constants'
import type { ApprovalModesViewProps, ReadRowProps, ReadViewProps } from './types'

/** Every tool chat registers that runs without a card (mcp-host's producer fixture). */
const NEVER_ASK_TOOLS = neverAskTools()

function ReadRow({ label, value, notes = [], children }: ReadRowProps) {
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
 * What the ceiling lets run. Manual names the Skip overrides; an
 * agent with no approval settings of its own takes its tools from the cluster
 * default, which the page cannot show.
 */
function modeDescription(
  ceiling: ApprovalCeiling,
  inherited: boolean,
  tools: EffectiveApproval['tools']
): string {
  if (ceiling === 'auto') return AUTO_DESCRIPTION
  if (ceiling === 'allow_all') return ALLOW_ALL_DESCRIPTION
  if (inherited) return manualDescription(CLUSTER_DEFAULT_SKIP_TEXT)
  return manualDescription(skipOverrides(tools).join(', ') || NO_SKIP_TEXT)
}

/** The ceiling fields of an effective block, to read with another block's tools. */
function ceilingOnly(
  approval: EffectiveApproval
): Pick<EffectiveApproval, 'modeCeiling' | 'modeCeilingSet' | 'ceilings'> {
  return {
    modeCeiling: approval.modeCeiling,
    modeCeilingSet: approval.modeCeilingSet,
    ceilings: approval.ceilings,
  }
}

/**
 * The Highest mode row's value and notes. With a stored `modeCeiling`, one
 * mode for every session. Without one, mcp-host reads the ceiling per
 * channel: Desktop and email at Manual, described as Manual, and Telegram,
 * Slack and Teams at Allow all, which has no approval step there.
 */
function highestMode(
  approval: EffectiveApproval,
  inherited: boolean
): { value: string; notes: string[]; manualApplies: boolean } {
  const ceiling = approval.modeCeiling
  if (approval.modeCeilingSet) {
    return {
      value: MODE_LABELS[ceiling],
      notes: [modeDescription(ceiling, inherited, approval.tools)],
      manualApplies: ceiling === 'manual',
    }
  }
  return {
    value: CEILING_NOT_SET_TEXT,
    notes: [
      CEILING_NOT_SET_NOTE,
      `Desktop and email: ${modeDescription('manual', inherited, approval.tools)}`,
      FIXED_CHANNEL_ALLOW_ALL_DESCRIPTION,
    ],
    manualApplies: true,
  }
}

/**
 * "Tools that never ask (N)": a disclosure, closed until opened, of every tool
 * with its conditions: about 50 tools do not read well inline. The Manual row
 * shows it, and so does the off switch's result.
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
 * The Host's chat provider and its stored judge model, shown without a badge.
 * An absent provider is OpenAI, as the Models & creds tab reads it.
 */
function judgeText(host: HostResource, model: string | null): string {
  const provider = host.spec?.model?.provider
  const label = getProviderDisplayLabel(
    typeof provider === 'string' && provider.trim() ? provider.trim() : 'openai'
  )
  return `${label} · ${model ?? JUDGE_DEFAULT_MODEL}`
}

function channelSwitchesText(channels: EffectiveApproval['channels']): string {
  return [
    DESKTOP_SWITCH_TEXT,
    ...CHANNEL_ORDER.map(
      type => `${CHANNEL_LABELS[type]} ${onOff(channels[type].allowModeChange)}`
    ),
  ].join(' · ')
}

/**
 * "Approval modes": the ceiling and what it lets run, the shell
 * judge in Auto and Allow all, and the channel switches. mcp-host reads the
 * ceiling and the channel switches from the agent's own block only, so an
 * agent with no approval settings of its own, like one that stores no
 * ceiling, runs Desktop and email at Manual and Telegram, Slack and Teams at
 * Allow all. Its heading, the tab's first, takes the focus from code only,
 * after a Retry that loads, so keyboard users are not dropped to the page body.
 */
export function ApprovalModesView({ host, headingRef, ceilingBlock }: ApprovalModesViewProps) {
  const titleId = useId()
  const block = approvalBlockOf(host)
  const approval = effectiveApproval(block)
  // The ceiling comes from the ceiling group's own source (lib/hostApprovalDisplay
  // `view`); the tools and the cluster-default wording from the composed Host.
  const ceiling = effectiveApproval(ceilingBlock)
  const mode = highestMode({ ...approval, ...ceilingOnly(ceiling) }, block === undefined)
  // The judge works in Auto, which a session can reach only under a stored
  // Auto or Allow all ceiling.
  const judged = ceiling.modeCeilingSet && ceiling.modeCeiling !== 'manual'
  return (
    <section aria-labelledby={titleId} className="cu-host-approvals-tab__group">
      <h3 className="cu-host-approvals-tab__title" id={titleId} ref={headingRef} tabIndex={-1}>
        {APPROVAL_MODES_TITLE}
      </h3>
      <dl className="cu-host-approvals-tab__rows">
        <ReadRow label={HIGHEST_MODE_LABEL} notes={mode.notes} value={mode.value}>
          {mode.manualApplies ? <NeverAskList /> : null}
        </ReadRow>
        {judged ? (
          <ReadRow
            label={JUDGE_LABEL}
            notes={[JUDGE_NOTE]}
            value={judgeText(host, approval.shellClassifierModel)}
          />
        ) : null}
        <ReadRow
          label={CHANNEL_SWITCHES_LABEL}
          notes={[CHANNEL_SETTINGS_NOTE]}
          value={channelSwitchesText(approval.channels)}
        />
      </dl>
    </section>
  )
}

/**
 * "Who can approve, or run above Manual, from a channel": the policy, and each channel's
 * `enabled` (on or off) and approvers (approvers match by exact string). An
 * agent with no approval settings of its own takes the policy, the approvers
 * and `enabled` from the cluster default, one row each.
 */
export function WhoCanRaiseView({ host }: ReadViewProps) {
  const titleId = useId()
  const block = approvalBlockOf(host)
  const approval = effectiveApproval(block)
  return (
    <section aria-labelledby={titleId} className="cu-host-approvals-tab__group">
      <h3 className="cu-host-approvals-tab__title" id={titleId}>
        {WHO_CAN_RAISE_TITLE}
      </h3>
      <dl className="cu-host-approvals-tab__rows">
        {block === undefined ? (
          <>
            <ReadRow label={POLICY_LABEL} value={CLUSTER_DEFAULT_TEXT} />
            <ReadRow label={APPROVERS_LABEL} value={CLUSTER_DEFAULT_TEXT} />
            <ReadRow label={CHANNELS_ENABLED_LABEL} value={CLUSTER_DEFAULT_TEXT} />
          </>
        ) : (
          <>
            <ReadRow
              label={POLICY_LABEL}
              notes={[CHANNEL_APPROVAL_ROWS_NOTE]}
              value={policyText(approval.policy)}
            />
            {CHANNEL_ORDER.map(type => {
              const { approvers, enabled } = approval.channels[type]
              const notes = [approvers.join(', ') || NO_APPROVERS_TEXT]
              if (type === 'email' && approvers.length > 0) notes.push(EMAIL_APPROVER_NOTE)
              return (
                <ReadRow
                  key={type}
                  label={CHANNEL_LABELS[type]}
                  notes={notes}
                  value={approvalsAllowedText(enabled)}
                />
              )
            })}
          </>
        )}
      </dl>
    </section>
  )
}

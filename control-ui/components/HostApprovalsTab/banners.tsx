'use client'

import React from 'react'
import { IconInfoCircle } from '@components/icons'
import type { HostResource } from '@lib/api'
import { type EffectiveChannel, effectiveApproval } from '@lib/approvalEffective'
import type { OffSwitchOutcome } from '@lib/hostApprovalSave'
import { manifestSignal } from '@lib/hostManifestSignal'
import { isPlainObject } from '@lib/unknownValue'
import {
  BLOCKED_FOR_LISTED_TEXT,
  CHANNEL_LABELS,
  CHANNEL_ORDER,
  INHERITING_BANNER_TEXT,
  MANIFEST_VALUES_CAP,
  MODE_LABELS,
  manifestBannerText,
  policyText,
} from './constants'

export { manifestSignal, type ManifestSignal } from '@lib/hostManifestSignal'

function listedPeopleCount(count: number): string {
  if (count === 0) return 'no listed people'
  return `${count} ${count === 1 ? 'listed person' : 'listed people'}`
}

/**
 * One channel the manifest sets, in the Approvals tab's terms: its channel
 * switch (`allowModeChange`), a count of its listed people (`approvers`), and
 * "blocked for listed people" only for `enabled: false`.
 */
function manifestChannelText(
  type: (typeof CHANNEL_ORDER)[number],
  channel: EffectiveChannel
): string {
  const parts = [
    channel.allowModeChange ? 'may run above Manual' : 'capped at Manual',
    listedPeopleCount(channel.approvers.length),
    ...(channel.enabled ? [] : [BLOCKED_FOR_LISTED_TEXT.toLowerCase()]),
  ]
  return `${CHANNEL_LABELS[type]}: ${parts.join(', ')}`
}

/**
 * The manifest's approval values as an admin reads them: only the keys the
 * manifest sets, with this page's labels. The listed people's IDs never show,
 * only a count per channel; per-tool overrides show as a count. A long text is cut
 * at `MANIFEST_VALUES_CAP` characters.
 */
export function manifestValuesText(values: Record<string, unknown>): string {
  const approval = effectiveApproval(values)
  const parts: string[] = []
  if (Object.hasOwn(values, 'modeCeiling')) {
    parts.push(`Highest mode: ${MODE_LABELS[approval.modeCeiling]}`)
  }
  if (Object.hasOwn(values, 'defaultPolicy')) parts.push(`Policy: ${policyText(approval.policy)}`)
  const channels = isPlainObject(values.channels) ? values.channels : {}
  for (const type of CHANNEL_ORDER) {
    if (Object.hasOwn(channels, type))
      parts.push(manifestChannelText(type, approval.channels[type]))
  }
  const toolCount = Object.keys(approval.tools).length
  if (toolCount > 0)
    parts.push(`${toolCount} per-tool ${toolCount === 1 ? 'override' : 'overrides'}`)
  if (approval.shellClassifierModel !== null) {
    parts.push(`Shell judge: ${approval.shellClassifierModel}`)
  }
  const text = parts.length > 0 ? parts.join('; ') : 'an empty approval block'
  return text.length > MANIFEST_VALUES_CAP ? `${text.slice(0, MANIFEST_VALUES_CAP - 1)}…` : text
}

/**
 * The manifest banner's text for the values `manifestSignal` found, or for
 * none (null).
 */
export function manifestWarningText(values: Record<string, unknown> | null): string {
  return manifestBannerText(values === null ? null : manifestValuesText(values))
}

/**
 * The manifest warning a switch's outcome adds,
 * or null when no manifest sets the agent's settings (and for a failure). The
 * answer's own signal comes first, since it can show values; otherwise the one
 * the switch's read showed before its write, which the write may have removed
 * (the apiserver moves a field to the manager whose write changed it). The
 * tab's result and the root toast both take it from here.
 */
export function switchManifestWarning(outcome: OffSwitchOutcome): string | null {
  if (outcome.kind === 'failed') return null
  const after = manifestSignal(outcome.stored)
  const manifest =
    after.managed || outcome.kind !== 'saved' ? after : (outcome.manifestBefore ?? after)
  return manifest.managed ? manifestWarningText(manifest.values) : null
}

/** The agent has no `spec.approval` of its own (absent or null; `{}` is its own). */
export function InheritingBanner() {
  return (
    <div className="cu-banner cu-banner--info cu-host-approvals-tab__banner">
      <IconInfoCircle aria-hidden height={16} width={16} />
      <span>{INHERITING_BANNER_TEXT}</span>
    </div>
  )
}

/** A manifest also sets the settings, so the next deploy puts them back. */
export function ManifestBanner({ values }: { values: Record<string, unknown> | null }) {
  return (
    <div className="cu-banner cu-banner--info cu-host-approvals-tab__banner">
      <IconInfoCircle aria-hidden height={16} width={16} />
      <span>{manifestWarningText(values)}</span>
    </div>
  )
}

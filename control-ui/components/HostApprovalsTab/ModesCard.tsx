'use client'

import React, { useId } from 'react'
import { CLUSTER_DEFAULT_TEXT } from '@components/HostApprovalSection/constants'
import { Button } from '@components/ui'
import type { HostResource } from '@lib/api'
import {
  type MessagingChannel,
  type SessionChannelType,
  cardSettingsOf,
  effectiveApproval,
} from '@lib/approvalEffective'
import { getProviderDisplayLabel } from '@lib/llm'
import { ModesCardEdit } from './ModesCardEdit'
import { NeverAskList, ReadRow, ResultRow, manualDescriptionOf } from './ReadViews'
import {
  ALLOW_ALL_DESCRIPTION,
  AUTO_DESCRIPTION,
  CHANNEL_SETTINGS_NOTE,
  EDIT_LABEL,
  FIXED_CHANNELS_ONLY_LABEL,
  FIXED_CHANNELS_ONLY_NOTE,
  FIXED_CHANNEL_ALLOW_ALL_DESCRIPTION,
  HIGHEST_MODE_LABEL,
  JUDGE_DEFAULT_MODEL,
  JUDGE_LABEL,
  JUDGE_NOTE,
  MODES_CARD_TITLE,
  MODE_LABELS,
  WHO_CAN_RAISE_LABEL,
  listedPeopleNote,
  policyText,
} from './constants'
import type { ModesCardProps } from './types'
import { useModesCard } from './useModesCard'

type Block = Record<string, unknown>

/**
 * The Highest mode row: the mode and its full description, and whether a chat
 * runs at Manual under it, so the row lists the tools that never ask. With no
 * stored `modeCeiling`, mcp-host reads the ceiling per channel: Allow all for
 * Telegram, Slack and Teams, with no approval step there, and Manual for
 * Desktop and email.
 */
function highestModeRow(block: Block): { value: string; notes: string[]; manualApplies: boolean } {
  const highestMode = cardSettingsOf(block).highestMode
  switch (highestMode) {
    case 'fixed_channels_only':
      return {
        value: FIXED_CHANNELS_ONLY_LABEL,
        notes: [FIXED_CHANNELS_ONLY_NOTE, FIXED_CHANNEL_ALLOW_ALL_DESCRIPTION],
        manualApplies: true,
      }
    case 'manual':
      return {
        value: MODE_LABELS.manual,
        notes: [manualDescriptionOf(block, false)],
        manualApplies: true,
      }
    case 'auto':
      return { value: MODE_LABELS.auto, notes: [AUTO_DESCRIPTION], manualApplies: false }
    case 'allow_all':
      return { value: MODE_LABELS.allow_all, notes: [ALLOW_ALL_DESCRIPTION], manualApplies: false }
  }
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

/**
 * The line under a channel's Result line: under a stored "Only listed
 * people", the people listed for it, the same distinct, non-empty entries
 * the line counts. None for Desktop, which has no list, and none for a
 * channel that lists no one.
 */
function listedNotes(
  block: Block,
  channel: SessionChannelType,
  listedPolicy: boolean
): readonly string[] {
  if (!listedPolicy || channel === 'rpc') return []
  const messaging = channel as MessagingChannel
  const people = effectiveApproval(block).channels[messaging].approvers.filter(id => id !== '')
  return people.length > 0 ? [listedPeopleNote(people, messaging === 'email')] : []
}

/**
 * The read view (spec section 6.2, "Read view") of the card's base: the
 * highest mode, the shell judge, the policy, and each chat type's Result line.
 */
function ReadView({
  block,
  inheriting,
  shown,
}: {
  block: Block
  inheriting: boolean
  shown: HostResource
}) {
  const approval = effectiveApproval(block)
  const mode = highestModeRow(block)
  // The judge works in Auto, which a session can reach only under a stored
  // Auto or Allow all ceiling.
  const judged = approval.modeCeilingSet && approval.modeCeiling !== 'manual'
  // An agent with no approval settings of its own takes its policy from the
  // cluster default, which the page cannot show.
  const listedPolicy = !inheriting && approval.policy === 'designated_approvers'
  return (
    <>
      <dl className="cu-host-approvals-tab__rows">
        <ReadRow label={HIGHEST_MODE_LABEL} notes={mode.notes} value={mode.value}>
          {mode.manualApplies ? <NeverAskList /> : null}
        </ReadRow>
        {judged ? (
          <ReadRow
            label={JUDGE_LABEL}
            notes={[JUDGE_NOTE]}
            value={judgeText(shown, approval.shellClassifierModel)}
          />
        ) : null}
        <ReadRow
          label={WHO_CAN_RAISE_LABEL}
          value={inheriting ? CLUSTER_DEFAULT_TEXT : policyText(approval.policy)}
        />
        <ResultRow
          block={block}
          notesOf={channel => listedNotes(block, channel, listedPolicy)}
          policyFromClusterDefault={inheriting}
        />
      </dl>
      <p className="cu-host-approvals-tab__note">{CHANNEL_SETTINGS_NOTE}</p>
    </>
  )
}

/**
 * The Modes and channels card (spec section 6.2): the highest mode, the
 * shell judge, who can run above Manual from a channel, and the Result line
 * of each chat type.
 *
 * Everything it shows comes from the card's base (`useModesCard`), which takes
 * the block's existence from the settings source, not from the composed Host:
 * in the display state's late-answer window the composed Host can carry an
 * empty block while the settings source has none, and the card then reads as
 * an agent with no approval settings of its own. Only the judge row's provider
 * comes from the Host the card last took.
 *
 * Its heading takes the focus from code only, after a Retry that loads, so
 * keyboard users are not dropped to the page body. Edit opens the edit view
 * (`ModesCardEdit`) on an edit session of the card's state; the heading stays
 * in both views. Save there is not wired to the save protocol yet: it shows
 * whether the draft can be saved, and sends nothing.
 */
export function ModesCard({
  stored,
  source,
  loadPending,
  ownBlockCreations,
  headingRef,
}: ModesCardProps) {
  const titleId = useId()
  const card = useModesCard({ stored, source, ownBlockCreations })
  const { base, stored: shown, editing } = card.state
  // With no Host there is nothing to read: the tab shows its skeleton or its
  // load error instead.
  if (shown === null) return null

  return (
    <section aria-labelledby={titleId} className="cu-host-approvals-tab__group">
      <div className="cu-host-approvals-tab__card-header">
        <h3 className="cu-host-approvals-tab__title" id={titleId} ref={headingRef} tabIndex={-1}>
          {MODES_CARD_TITLE}
        </h3>
        {editing ? null : (
          <Button size="sm" variant="ghost" onClick={card.edit}>
            {EDIT_LABEL}
          </Button>
        )}
      </div>
      {editing ? (
        <ModesCardEdit
          card={card}
          loadPending={loadPending}
          saving={false}
          onSave={() => undefined}
        />
      ) : (
        <ReadView block={base.block ?? {}} inheriting={!base.blockExists} shown={shown} />
      )}
    </section>
  )
}

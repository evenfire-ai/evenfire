'use client'

import React, { useSyncExternalStore } from 'react'
import { Button } from '@components/ui'
import { approvalBlockOf, effectiveApproval } from '@lib/approvalEffective'
import { skipOverrides } from '@lib/approvalToolCatalog'
import {
  approvalWarningSentences,
  isSettingManual,
  subscribeSettingManual,
} from '@lib/hostApprovalSave'
import { NeverAskList } from './ReadViews'
import { switchManifestWarning } from './banners'
import {
  ALREADY_MANUAL_TEXT,
  APPLIED_AT_NEXT_CALL_TEXT,
  APPROVALS_OFF_NOTE,
  CHATS_ALREADY_GAVE_TEXT,
  CREATED_BLOCK_TEXT,
  HOW_TO_CHANGE_LABEL,
  HOW_TO_CHANGE_URL,
  MANUAL_SAVED_TEXT,
  NEVER_ASK_LISTED_BELOW_TEXT,
  NO_EFFECT_WHEN_OFF_TEXT,
  NO_SKIP_TEXT,
  PER_TOOL_SECTION_ID,
  SETTING_MANUAL_LABEL,
  SET_MANUAL_LABEL,
  SKIP_TOOLS_TEXT,
  STILL_RUNNING_HOW_TO_URL,
  STILL_RUNNING_TEXT,
  offSwitchCommandLines,
  offSwitchFailedText,
} from './constants'
import type { FailedResultProps, OffSwitchProps, SavedResultProps } from './types'

/**
 * The switch's success message, for a run that stored Manual or found it. Its
 * Skip list comes from the switch's own read or write (`outcome.stored`),
 * never from the page, with every stored key set to Skip whatever its name.
 * That Host has approval settings of its own: the switch reports Manual only
 * from a stored `modeCeiling`. When the run's own write created them
 * (`created`, spec §6.3 B1), the message says so, and what that replaced,
 * before step 7's text from "Still running without a card". The never-ask
 * list, the mcp-host producer fixture's, is "listed below", in the read
 * view's disclosure.
 */
function SavedMessage({ outcome }: SavedResultProps) {
  const block = approvalBlockOf(outcome.stored)
  const skip = skipOverrides(effectiveApproval(block).tools).join(', ') || NO_SKIP_TEXT
  const lead = [
    MANUAL_SAVED_TEXT,
    ...(outcome.kind === 'already' ? [ALREADY_MANUAL_TEXT] : []),
    APPLIED_AT_NEXT_CALL_TEXT,
    ...(outcome.kind === 'saved' && outcome.created ? [CREATED_BLOCK_TEXT] : []),
  ].join(' ')
  return (
    <p>
      {`${lead} `}
      <a className="cu-link" href={STILL_RUNNING_HOW_TO_URL} rel="noreferrer" target="_blank">
        {STILL_RUNNING_TEXT}
      </a>
      {': '}
      <a className="cu-link" href={`#${PER_TOOL_SECTION_ID}`}>
        {SKIP_TOOLS_TEXT}
      </a>
      {` (${skip}); ${NEVER_ASK_LISTED_BELOW_TEXT}; ${CHATS_ALREADY_GAVE_TEXT} ${NO_EFFECT_WHEN_OFF_TEXT}`}
    </p>
  )
}

/**
 * The page's sentence for each approval warning code of the write's answer
 * (`outcome.warnings`, spec §6.3 B1 and §6.9 step 10, D11), never
 * control-api's message, which names spec paths: the write lowered the
 * ceiling while a Telegram, Slack or Teams channel of the agent is active, or
 * control-api could not check whether one is. In the live region with the
 * message, so it is announced with it.
 */
function WarningSentences({ outcome }: SavedResultProps) {
  if (outcome.kind !== 'saved') return null
  return approvalWarningSentences(outcome.warnings).map(sentence => (
    <p key={sentence}>{sentence}</p>
  ))
}

/**
 * The success message's manifest addition, worded as the manifest banner,
 * from the switch's own read before its write, or its write's answer
 * (`switchManifestWarning`, which the root toast also uses).
 */
function ManifestWarning({ outcome }: SavedResultProps) {
  const warning = switchManifestWarning(outcome)
  if (warning === null) return null
  return <p className="cu-host-approvals-tab__switch-manifest">{warning}</p>
}

/**
 * A failed run's kubectl command, after its own intro and with the line under
 * it (`offSwitchCommandLines`, spec §6.3 B1): the merge patch that adds the
 * block, with its caveat; the command that removes an empty block, with the
 * reload line; or the how-to's JSON patch.
 */
function FailedCommand({ command }: { command: string }) {
  const { intro, line } = offSwitchCommandLines(command)
  return (
    <>
      <p>{intro}</p>
      <pre className="cu-code-block">{command}</pre>
      {line !== null ? <p>{line}</p> : null}
    </>
  )
}

/**
 * Step 6: a failed run's last error and its kubectl command, when the outcome
 * has one: the command that removes an empty block when the run may have
 * left one it could not remove, the merge patch that adds the block when the
 * run's last read had none, else the how-to's JSON patch. After the
 * older-CRD failure it has none (`fallback: null`): on that cluster the
 * command stores nothing either, and the message ends with the older-CRD
 * hint instead, in the same paragraph (`offSwitchFailedText`). An alert,
 * which is announced as it appears.
 */
function FailedResult({ outcome }: FailedResultProps) {
  return (
    <div className="cu-banner cu-banner--error cu-host-approvals-tab__switch-result" role="alert">
      <p>{offSwitchFailedText(outcome)}</p>
      {outcome.fallback !== null ? <FailedCommand command={outcome.fallback} /> : null}
    </div>
  )
}

/**
 * "Set to Manual now", with its static line and link, and the outcome of the
 * last run this tab showed.
 *
 * It needs no loaded data, so the tab renders it in every state, and it is
 * never disabled from the page's copy of the ceiling, which can be older than
 * the Host. While a run goes on for the agent, started in this tab or another,
 * every tab that shows the agent reads "Setting Manual…" and ignores a press,
 * since the switch is single-flight per agent. The button
 * then has `aria-disabled`, not `disabled`, so the admin who pressed it keeps
 * the focus, as with the tab's Retry.
 *
 * The message's polite live region is mounted with the switch and stays
 * empty until a run settles here, so the message is announced as it appears:
 * a polite region inserted with its text already in it is
 * not reliably announced. It holds the message only. The never-ask disclosure
 * and the manifest warning sit beside it, so opening the disclosure re-reads
 * nothing. Their box takes the result's style only while it shows one. A
 * failure is an alert of its own.
 */
export function OffSwitch({ host, result, onSetManual }: OffSwitchProps) {
  const running = useSyncExternalStore(
    subscribeSettingManual,
    () => isSettingManual(host),
    () => false
  )
  const saved = result !== null && result.kind !== 'failed' ? result : null
  return (
    <div className="cu-host-approvals-tab__switch">
      <div className="cu-host-approvals-tab__switch-bar">
        <Button
          aria-disabled={running || undefined}
          size="sm"
          onClick={running ? undefined : onSetManual}
        >
          {running ? SETTING_MANUAL_LABEL : SET_MANUAL_LABEL}
        </Button>
        <p className="cu-host-approvals-tab__switch-note">
          <span>{APPROVALS_OFF_NOTE}</span>{' '}
          <a className="cu-link" href={HOW_TO_CHANGE_URL} rel="noreferrer" target="_blank">
            {HOW_TO_CHANGE_LABEL}
          </a>
        </p>
      </div>
      <div
        className={
          saved ? 'cu-banner cu-banner--info cu-host-approvals-tab__switch-result' : undefined
        }
      >
        <div aria-live="polite" role="status">
          {saved ? (
            <>
              <SavedMessage outcome={saved} />
              <WarningSentences outcome={saved} />
            </>
          ) : null}
        </div>
        {saved ? (
          <>
            <NeverAskList />
            <ManifestWarning outcome={saved} />
          </>
        ) : null}
      </div>
      {result?.kind === 'failed' ? <FailedResult outcome={result} /> : null}
    </div>
  )
}

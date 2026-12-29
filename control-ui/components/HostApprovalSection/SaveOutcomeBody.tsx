import React from 'react'
import { Button } from '@components/ui'
import { notStoredMessage } from '@lib/hostApprovalSave'
import { RECONFIRM_NOT_SENT_MESSAGE, SAVE_REFUSED_TEXT } from './constants'
import { refusedFieldText, saveStopReason, storedNowText } from './outcomeTexts'
import type { SaveOutcomeBodyProps } from './types'

/**
 * What the error banner of a save says, for the outcomes the per-tool section
 * and the Modes and channels card share. Each owns its banner, and passes its
 * own words for a conflict.
 */
export function SaveOutcomeBody({
  outcome,
  conflictText,
  createdHere,
  retry,
}: SaveOutcomeBodyProps): React.ReactElement {
  switch (outcome.kind) {
    case 'conflict':
      return <>{conflictText}</>
    case 'reconfirm':
      return <>{RECONFIRM_NOT_SENT_MESSAGE}</>
    case 'refused':
      return (
        <>
          <p className="cu-host-approval-section__message-text">{SAVE_REFUSED_TEXT}</p>
          <ul className="cu-host-approval-section__message-list">
            {outcome.errors.map(error => (
              <li key={`${error.field} ${error.message}`}>{refusedFieldText(error)}</li>
            ))}
          </ul>
        </>
      )
    case 'not_stored':
      return (
        <>
          <p className="cu-host-approval-section__message-text">
            {notStoredMessage(outcome.fields)}
          </p>
          <p className="cu-host-approval-section__message-text">
            {storedNowText(outcome.fields, outcome.live)}
          </p>
        </>
      )
    case 'error':
      return (
        <>
          <p className="cu-host-approval-section__message-text">{outcome.message}</p>
          {retry ? (
            <Button disabled={retry.disabled} size="sm" variant="ghost" onClick={retry.onRetry}>
              Retry
            </Button>
          ) : null}
        </>
      )
    case 'maybe':
      return <>{outcome.message}</>
    case 'created_elsewhere':
    case 'unsupported':
    case 'gave_up':
      return <>{saveStopReason(outcome, createdHere)}</>
  }
}

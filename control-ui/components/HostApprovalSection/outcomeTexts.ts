/**
 * The words of a stopped save that the per-tool section, the Modes and
 * channels card and the tab's root toasts share, so an outcome reads the same
 * wherever it shows.
 */
import {
  APPROVAL_CREATED_ELSEWHERE_MESSAGE,
  TOOLS_CHANGED_MESSAGE,
  fieldsUnsupportedMessage,
} from '@lib/hostApprovalSave'
import { BLOCK_CREATED_SAVE_AGAIN_TEXT, SAVE_REFUSED_TEXT } from './constants'
import type { SaveStop } from './types'

/** One field of a refused save: `field: message`, or the message alone without a field. */
export function refusedFieldText({ field, message }: { field: string; message: string }): string {
  return field ? `${field}: ${message}` : message
}

/**
 * What a `not_stored` field holds now, as the message names it: a `tools.*`
 * override by its row's state, any other setting by its value.
 */
function storedValueText(field: string, value: unknown): string {
  if (field.startsWith('tools.')) {
    return value === true ? 'Required' : value === false ? 'Skip' : 'Default'
  }
  if (value === null || value === undefined) return 'not set'
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/** What is live for each field the cluster did not store (`not_stored`). */
export function storedNowText(fields: readonly string[], live: Record<string, unknown>): string {
  return `Stored now: ${fields.map(field => `${field}: ${storedValueText(field, live[field])}`).join('; ')}`
}

/**
 * Why a save that stopped wrote nothing, in one line, for either card. A
 * conflict points at no card, so a root toast can show it. `createdHere`: a
 * write of this tab created the block the save stopped at.
 */
export function saveStopReason(outcome: SaveStop, createdHere: boolean): string {
  switch (outcome.kind) {
    case 'conflict':
      return TOOLS_CHANGED_MESSAGE
    case 'created_elsewhere':
      return createdHere ? BLOCK_CREATED_SAVE_AGAIN_TEXT : APPROVAL_CREATED_ELSEWHERE_MESSAGE
    case 'unsupported':
      return fieldsUnsupportedMessage(outcome.fields)
    case 'refused':
      return `${SAVE_REFUSED_TEXT} ${outcome.errors.map(refusedFieldText).join('; ')}`
    case 'error':
    case 'gave_up':
      return outcome.message
  }
}

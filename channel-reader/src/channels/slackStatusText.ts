import type { ProgressStep } from '../types'
import { codePointCut } from './slackText'

/** Our own limit: Slack documents none for one entry of `loading_messages`. */
const SLACK_STATUS_TEXT_LIMIT = 50

/**
 * Who sees the status. `private` is a direct message with one person, whose
 * channel id starts with `D`; every other conversation is `shared`.
 */
export type StatusTextMode = 'private' | 'shared'

/**
 * The status text for the newest running step, or null when no step runs.
 * In a `private` conversation it is the sentence the model wrote about the
 * step. In a `shared` one, or without a sentence, it names the tool only.
 */
export function statusTextForSteps(steps: ProgressStep[], mode: StatusTextMode): string | null {
  const step = steps.filter(candidate => candidate.state === 'running').at(-1)
  if (!step) return null
  const sentence = mode === 'private' ? oneLine(step.intentSummary) : ''
  const text = sentence || oneLine(`Using ${step.displayName}`)
  return text.slice(0, codePointCut(text, SLACK_STATUS_TEXT_LIMIT))
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

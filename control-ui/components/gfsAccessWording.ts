import type { GfsSubjectInput } from '@lib/api'

export type GfsAccessWording = {
  /** The entry authorizes nobody: a host resolves only to its own key, never to a Context's. */
  inactive: boolean
  /** How a sentence names the subject after its first word. */
  mention: string
  changed: string
  directEntry: string
  editorMayRemain: string
  existingKept: string
  stillEditor: string
  stillThere: string
}

export function isInactiveAccessEntry(subject: GfsSubjectInput): boolean {
  return subject.type === 'context'
}

/** The words that say who has access, or, for an inactive entry, that avoid saying it. */
export function gfsAccessWording(subject: GfsSubjectInput, label: string): GfsAccessWording {
  if (!isInactiveAccessEntry(subject)) {
    return {
      inactive: false,
      mention: label,
      changed: 'Changed grant access',
      directEntry: 'direct access',
      editorMayRemain: 'Editor access may remain',
      existingKept: 'existing access was kept',
      stillEditor: 'still grant Editor access',
      stillThere: 'still grants access',
    }
  }
  const mention = `${label.charAt(0).toLowerCase()}${label.slice(1)}`
  return {
    inactive: true,
    mention,
    changed: `Changed the role of ${mention}`,
    directEntry: 'the entry',
    editorMayRemain: 'its Editor role may remain',
    existingKept: 'the existing entry was kept',
    stillEditor: 'still have the Editor role',
    stillThere: 'still has the entry',
  }
}

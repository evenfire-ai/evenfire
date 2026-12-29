import { describe, expect, it } from 'vitest'
import { MAX_EDITOR_BYTES, isEditorSupportedName } from './editorPolicy.js'

describe('editor file eligibility', () => {
  it('accepts only the approved ASCII case-insensitive extensions', () => {
    for (const name of ['note.md', 'NOTE.MD', 'note.MarkDown', 'note.TXT'])
      expect(isEditorSupportedName(name)).toBe(true)
    for (const name of ['note.pdf', 'note.md.bak', 'markdown', 'note.txｔ', 'note.marKdown'])
      expect(isEditorSupportedName(name)).toBe(false)
    expect(MAX_EDITOR_BYTES).toBe(2_097_152)
  })
})

/** Shared encoded-byte limit for editor admission, transport and serialization. */
export const MAX_EDITOR_BYTES = 2 * 1024 * 1024

/** Existing editable formats use ASCII case-insensitive filename extensions. */
export function isEditorSupportedName(name: string): boolean {
  return /\.(?:md|markdown|txt)$/i.test(name)
}

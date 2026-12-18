/**
 * Best-effort substring redaction for artifacts streamed through mcp-host.
 *
 * The shell output sanitizer covers stdout/stderr, but an approved shell step
 * can still write secret-bearing env output to disk. Runtime downloads must
 * apply the same ConfigStore secret-entry boundary before bytes leave mcp-host.
 */
export type ArtifactSecretEntry = {
  name: string
  value: string
}

/**
 * The forms a configured secret takes in text: the plain value and, when
 * different, its JSON string encoding (a value holding `"`, `\` or a control
 * character appears escaped inside raw JSON). The encoded form, never shorter,
 * comes first so the plain pass cannot split it. Callers skip values too short
 * to redact, by the length of the value: escaping must not make one eligible.
 */
export function configuredSecretForms(value: string): string[] {
  const encoded = JSON.stringify(value).slice(1, -1)
  return encoded === value ? [value] : [encoded, value]
}

export function redactArtifactBuffer(
  buf: Buffer,
  entries: ArtifactSecretEntry[]
): { buffer: Buffer; redactedCount: number } {
  if (entries.length === 0) return { buffer: buf, redactedCount: 0 }

  let text = buf.toString('latin1')
  const redacted = new Set<ArtifactSecretEntry>()

  // Sorted by form across all secrets, not by value: the encoded form of a
  // short value can hold a longer value of another secret, which would split it.
  const forms = entries
    .filter(entry => entry.value && entry.value.length >= 4)
    .flatMap(entry => configuredSecretForms(entry.value).map(form => ({ entry, form })))
    .sort((a, b) => b.form.length - a.form.length)
  for (const { entry, form } of forms) {
    const formAsLatin1 = Buffer.from(form, 'utf-8').toString('latin1')
    if (!text.includes(formAsLatin1)) continue

    const before = text
    text = text.split(formAsLatin1).join(`[REDACTED:${entry.name}]`)
    if (text !== before) redacted.add(entry)
  }

  if (redacted.size === 0) return { buffer: buf, redactedCount: 0 }
  return { buffer: Buffer.from(text, 'latin1'), redactedCount: redacted.size }
}

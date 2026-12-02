import { BasicSafety, type SecretEntriesProvider } from './safety'

/**
 * Session titles are re-redacted with the operator secret list before they
 * leave the host (session list, session catalog). Uses the non-logging
 * redaction primitive so a page of titles does not emit a log line per title,
 * and skips `sanitizeError`, which would truncate a legit title.
 */
export function createSessionTitleRedactor(
  secretEntries: SecretEntriesProvider
): (rawTitle: string) => string {
  const safety = new BasicSafety(secretEntries)
  return rawTitle =>
    safety.sanitizeFreeformContent(rawTitle, {
      secretWarning: 'Potential secret detected in session title',
    }).content
}

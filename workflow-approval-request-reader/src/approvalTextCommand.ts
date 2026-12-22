const APPROVAL_COMMAND_WITH_TARGET_RE =
  /^[\\/](?:approve|deny)\s+([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)$/i
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * True for the text approval commands channel-reader acts on, whatever the provider: the
 * six fixed commands, and `/approve <workflow>` or `/deny <workflow>` (with `\` in place
 * of `/`) where the workflow name is neither `always` nor a UUID. `commandText` is the
 * message text without the bot's own mention, whitespace collapsed and ends trimmed.
 */
export function isApprovalTextCommand(commandText: string): boolean {
  const text = commandText.toLowerCase()
  if (
    text === '/approve' ||
    text === '/approve always' ||
    text === '/deny' ||
    text === '\\approve' ||
    text === '\\approve always' ||
    text === '\\deny'
  ) {
    return true
  }
  const target = APPROVAL_COMMAND_WITH_TARGET_RE.exec(text)?.[1]
  return !!target && target !== 'always' && !UUID_RE.test(target)
}

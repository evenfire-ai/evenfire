const MAX_CODE_POINTS = 80

/** Line breaks, control characters and characters that show nothing. */
const REMOVED = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu

/**
 * Whether the text matches `\S+@\S+\.\S+`. Written without the regular
 * expression because names have no length limit in the database and its
 * backtracking is not linear.
 */
function holdsEmailAddress(text: string): boolean {
  return text.split(/\s+/).some(word => {
    const at = word.indexOf('@', 1)
    return at !== -1 && word.slice(at + 2, -1).includes('.')
  })
}

/**
 * The form of a person's, team's or app's name that other people may see:
 * without line breaks, control or invisible characters, trimmed, and cut at 80
 * code points. `null` when nothing is left or when the name holds an email
 * address. The address is looked for before the cut, so a name whose address
 * crosses the limit is refused too.
 */
export function shownName(name: string | null | undefined): string | null {
  const text = (name ?? '').replace(REMOVED, '').trim()
  if (!text || holdsEmailAddress(text)) return null
  return Array.from(text).slice(0, MAX_CODE_POINTS).join('')
}

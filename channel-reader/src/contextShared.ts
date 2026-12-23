/**
 * The rules of a conversation read that do not depend on the provider: which
 * messages are included, how much text a body may carry, in which order unknown
 * senders are asked about, and how names and mentions are shown.
 */

/** Included text a body may carry, in UTF-16 code units (`String.length`). */
export const CONTEXT_TEXT_MAX_CHARS = 256_000

/** Longest name or label, in code points. */
export const CONTEXT_NAME_MAX_CODE_POINTS = 80

/** The label of a person or app whose name is not known. */
export const CONTEXT_UNNAMED_LABEL = 'unnamed account'

/** Most entries of one list of mentions; mcp-host refuses a longer one. */
export const CONTEXT_MENTIONS_MAX = 50

const LINE_BREAKS_AND_TABS = /[\t\n\v\f\r\u0085\u2028\u2029]/g
// Control, format, surrogate, line and paragraph separator and invisible
// characters, and the brackets of mention tokens and of tags.
const REMOVED_FROM_NAMES = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}<>]/gu

function firstCodePoints(text: string, count: number): string {
  // No code point is longer than two units, so the slice bounds the split.
  return [...text.slice(0, count * 2)].slice(0, count).join('')
}

/**
 * A name as it may be shown: one line, no invisible character, no `<` or `>`
 * (so it can form neither a mention token nor a closing tag), at most
 * CONTEXT_NAME_MAX_CODE_POINTS code points. Null when nothing is left.
 */
export function normalizeContextName(raw: string): string | null {
  const name = raw
    .replace(LINE_BREAKS_AND_TABS, ' ')
    .replace(REMOVED_FROM_NAMES, '')
    .replace(/\s+/g, ' ')
    .trim()
    .normalize('NFC')
  return firstCodePoints(name, CONTEXT_NAME_MAX_CODE_POINTS) || null
}

/** The labels of one body: each id has one, and no two ids share one. */
export class UniqueLabels {
  private readonly labels = new Map<string, string>()
  private readonly taken = new Set<string>()
  /** The last number given per name. Labels are never freed, so the next search starts there. */
  private readonly lastNumber = new Map<string, number>()

  /**
   * The label of `id`: the one it already has; else `knownName`, or the unnamed
   * label, with ` (2)`, ` (3)`, … when an earlier id has it.
   */
  labelOf(id: string, knownName: string | null | undefined): string {
    const known = this.labels.get(id)
    if (known !== undefined) return known
    const name = knownName ?? CONTEXT_UNNAMED_LABEL
    let number = this.lastNumber.get(name) ?? 0
    let label: string
    do {
      number += 1
      const suffix = number === 1 ? '' : ` (${number})`
      label = firstCodePoints(name, CONTEXT_NAME_MAX_CODE_POINTS - suffix.length) + suffix
    } while (this.taken.has(label))
    this.lastNumber.set(name, number)
    this.taken.add(label)
    this.labels.set(id, label)
    return label
  }
}

/**
 * Each kind and text once, in the order they appear, the first
 * CONTEXT_MENTIONS_MAX. A mention without a kind is not listed.
 */
export function distinctMentions<Kind extends string>(
  shown: Iterable<{ kind: Kind | null; text: string }>
): { kind: Kind; text: string }[] {
  const found = new Map<string, { kind: Kind; text: string }>()
  for (const { kind, text } of shown) {
    const key = `${kind} ${text}`
    if (kind && !found.has(key) && found.size < CONTEXT_MENTIONS_MAX) {
      found.set(key, { kind, text })
    }
  }
  return [...found.values()]
}

/**
 * The order in which senders are asked about: the root's first, then the others
 * from the newest message to the oldest, each id once. `null` is a message
 * without a sender.
 */
export function senderAskOrder(
  rootSender: string | null,
  sendersOldestFirst: readonly (string | null)[]
): string[] {
  const ordered = new Set<string>()
  if (rootSender) ordered.add(rootSender)
  for (let index = sendersOldestFirst.length - 1; index >= 0; index -= 1) {
    const sender = sendersOldestFirst[index]
    if (sender) ordered.add(sender)
  }
  return [...ordered]
}

/** The included messages of a window, newest first, and how many are left out. */
export interface IncludedMessages<Included> {
  root: Included | null
  newestFirst: Included[]
  omittedOutside: number
}

/** `include` answers null for a message whose sender is not included. */
export function includeMessages<Message, Included>(
  root: Message | null,
  messagesOldestFirst: readonly Message[],
  include: (message: Message) => Included | null
): IncludedMessages<Included> {
  let omittedOutside = 0
  const included = (message: Message): Included | null => {
    const entry = include(message)
    if (entry === null) omittedOutside += 1
    return entry
  }
  const includedRoot = root === null ? null : included(root)
  const newestFirst: Included[] = []
  for (let index = messagesOldestFirst.length - 1; index >= 0; index -= 1) {
    const entry = included(messagesOldestFirst[index]!)
    if (entry !== null) newestFirst.push(entry)
  }
  return { root: includedRoot, newestFirst, omittedOutside }
}

/**
 * The character stop. Newest first, a message is kept while the kept text, with
 * the `charsBefore` already kept, stays within CONTEXT_TEXT_MAX_CHARS. The first
 * one that does not fit and every older one are `dropped`.
 */
export function keepNewestWithinTextLimit<Message, Rendered extends { text: string }>(
  newestFirst: readonly Message[],
  charsBefore: number,
  render: (message: Message) => Rendered
): { keptNewestFirst: { message: Message; rendered: Rendered }[]; dropped: number } {
  let keptChars = charsBefore
  const keptNewestFirst: { message: Message; rendered: Rendered }[] = []
  for (const [index, message] of newestFirst.entries()) {
    const rendered = render(message)
    if (keptChars + rendered.text.length > CONTEXT_TEXT_MAX_CHARS) {
      return { keptNewestFirst, dropped: newestFirst.length - index }
    }
    keptChars += rendered.text.length
    keptNewestFirst.push({ message, rendered })
  }
  return { keptNewestFirst, dropped: 0 }
}

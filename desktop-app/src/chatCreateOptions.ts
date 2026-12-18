import type { ChatCreateOptions } from './types.js'

const ISO_INSTANT_WITH_ZONE =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/

/** An ISO 8601 instant with an explicit zone, on a real calendar day. */
function parseIsoInstant(value: unknown): number {
  if (typeof value !== 'string') return NaN
  const match = ISO_INSTANT_WITH_ZONE.exec(value)
  if (!match) return NaN
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  // `Date.parse` rolls "02-30" over into March instead of refusing it.
  const calendarDay = new Date(Date.UTC(year, month - 1, day))
  if (calendarDay.getUTCMonth() !== month - 1 || calendarDay.getUTCDate() !== day) return NaN
  return Date.parse(value)
}

/**
 * Creation options from the renderer. An invalid value is refused rather than
 * dropped: dropping `updatedAt` would stamp the entry with now, which moves an
 * old server session to the top of the list.
 */
export function sanitizeChatCreateOptions(input: unknown): ChatCreateOptions {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid chat create options')
  }
  const value = input as Record<string, unknown>
  const options: ChatCreateOptions = {}
  if (value.title !== undefined) {
    const title = typeof value.title === 'string' ? value.title.trim() : ''
    if (!title) throw new Error('Invalid chat title')
    options.title = title
  }
  if (value.updatedAt !== undefined) {
    // `Date.parse` alone takes "1", "Nov 29" or extended years; only the
    // timestamp shape the catalog and the turns carry is accepted.
    const parsed = parseIsoInstant(value.updatedAt)
    if (!Number.isFinite(parsed)) throw new Error('Invalid chat updatedAt')
    options.updatedAt = new Date(parsed).toISOString()
  }
  if (value.origin !== undefined) {
    if (value.origin !== 'local') throw new Error('Invalid chat origin')
    options.origin = 'local'
  }
  return options
}

/**
 * The reference model of a Teams bot's participation in one channel thread. It is
 * written from the rules of the feature, not from the code that implements them:
 *
 * - a mention of the bot that opens a conversation makes the bot take part, when its
 *   author has access to the bot;
 * - so does a reply under the bot's own first post, whoever writes it;
 * - a message that names another bot, seen when the bot takes part or making it take
 *   part, shares the thread for good;
 * - a message that names another bot before the bot takes part does not count;
 * - who writes a message that names another bot does not matter.
 *
 * The bot's own record of one thread is `absent`, `alone` or `shared`. The state a
 * reader of the thread sees also depends on our other bots (`threadStateOf`).
 */
export type OwnRecord = 'absent' | 'alone' | 'shared'

export type ThreadState = 'none' | 'sole' | 'shared'

/**
 * How the read of the thread's first post ended for one call:
 * `not_read`, `answered`, `refused` (the app may not read it) or `failed`.
 */
export type AuthorRead = 'not_read' | 'answered' | 'refused' | 'failed'

/**
 * Who writes a message: a linked person with access to our bots (`allowed`), a person
 * without access (`denied`), a person with access whom no message has linked yet
 * (`first`), or a person whose access cannot be checked (`undecided`), also anybody who
 * needs a member lookup while the lookups of the bot's channel are paused.
 */
export const AUTHORS = ['allowed', 'denied', 'first', 'undecided'] as const
export type Author = (typeof AUTHORS)[number]

/** Whether the author is known to have access. For `undecided` the call fails instead. */
export const hasAccess = (author: Author) => author === 'allowed' || author === 'first'

/** One call that reports a message of the thread, with its place in time. */
export type ThreadCall = {
  id: string
  /** Position in the run's single clock; `end` is when the answer was computed. */
  start: number
  end: number
  namesThisBot: boolean
  namesAnotherBot: boolean
  opensThread: boolean
  author: Author
  authorRead: AuthorRead
}

/** The bot's record after one call, when nothing else runs. */
export function applyCall(record: OwnRecord, call: ThreadCall, rootIsOurs: boolean): OwnRecord {
  if (call.authorRead === 'failed') return record
  if (record !== 'absent') return call.namesAnotherBot ? 'shared' : record
  const takesPart = call.namesThisBot
    ? call.namesAnotherBot || (call.opensThread && hasAccess(call.author))
    : rootIsOurs && call.authorRead !== 'refused'
  if (!takesPart) return 'absent'
  return call.namesAnotherBot ? 'shared' : 'alone'
}

export type ReachableRecords = {
  /** Every record the thread can end with. */
  final: Set<OwnRecord>
  /** Per call id, every record the thread can have right after that call. */
  after: Map<string, Set<OwnRecord>>
}

/**
 * Every outcome of the calls in any order that respects time: a call that ended before
 * another one started comes first; calls that overlap come in either order. Calls that
 * never overlap have exactly one outcome.
 */
export function reachableRecords(
  calls: readonly ThreadCall[],
  rootIsOurs: boolean
): ReachableRecords {
  if (calls.length > 16) throw new Error(`too many calls for one thread: ${calls.length}`)
  const after = new Map<string, Set<OwnRecord>>(calls.map(call => [call.id, new Set()]))
  if (after.size !== calls.length) throw new Error('call ids are not unique')
  const before = calls.map(call =>
    calls.reduce((mask, other, index) => (other.end < call.start ? mask | (1 << index) : mask), 0)
  )
  const complete = (1 << calls.length) - 1
  const records: Array<Set<OwnRecord>> = Array.from({ length: complete + 1 }, () => new Set())
  records[0]!.add('absent')
  for (let done = 0; done <= complete; done += 1) {
    for (const record of records[done]!) {
      calls.forEach((call, index) => {
        const bit = 1 << index
        if (done & bit || (before[index]! & done) !== before[index]) return
        const next = applyCall(record, call, rootIsOurs)
        after.get(call.id)!.add(next)
        records[done | bit]!.add(next)
      })
    }
  }
  return { final: records[complete]!, after }
}

/** The state of the thread for a bot, from its own record and our other bots' records. */
export function threadStateOf(own: OwnRecord, anotherOfOursTakesPart: boolean): ThreadState {
  if (own === 'absent') return 'none'
  return own === 'shared' || anotherOfOursTakesPart ? 'shared' : 'sole'
}

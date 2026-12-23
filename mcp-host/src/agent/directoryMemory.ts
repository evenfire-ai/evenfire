import type { ChatMessage, PendingApproval } from '../core/types'

/**
 * - `open`: no directory answer is in what the turn started from.
 * - `closed`: an earlier turn in that history looked up the directory.
 * - `marked`: this turn looked it up.
 */
type DirectoryState = 'open' | NonNullable<ChatMessage['directoryState']>

const RANK: Record<DirectoryState, number> = { open: 0, closed: 1, marked: 2 }

/**
 * Whether the current turn can hold an answer of the channel directory. While it
 * can, `memory_write` refuses the memory that everybody who talks to the agent
 * reads. Other tools do not ask.
 *
 * It only goes up inside a turn: compaction can cut the marked messages while
 * the model still has what it read in its context, or has repeated it.
 */
export class DirectoryMemory {
  private state: DirectoryState = 'open'

  private raise(to: DirectoryState): void {
    if (RANK[to] > RANK[this.state]) this.state = to
  }

  /** Reads the history a turn starts from, after it was compacted. */
  startFrom(history: readonly ChatMessage[]): void {
    if (history.some(message => message.directoryTurn)) this.raise('closed')
  }

  /** A directory request is about to be sent; it counts whatever it answers. */
  markLookup(): void {
    this.raise('marked')
  }

  isSharedMemoryClosed(): boolean {
    return this.state !== 'open'
  }

  /**
   * Writes the state on the last message of the approval's snapshot, for a
   * resume in another executor. The loop keeps its own message list, so the
   * snapshot is copied.
   */
  stamp(approval: PendingApproval): void {
    const last = approval.context_snapshot?.at(-1)
    if (this.state === 'open' || !last) return
    approval.context_snapshot = [
      ...approval.context_snapshot!.slice(0, -1),
      { ...last, directoryState: this.state },
    ]
  }

  /** Takes the state back from a stored approval; one without it changes nothing. */
  restore(approval: PendingApproval): void {
    this.raise(approval.context_snapshot?.at(-1)?.directoryState ?? 'open')
  }
}

import { HOST_MAX_RUNNING_HELPERS } from './limits'

/**
 * One running-helper slot. A helper waiting on a person gives its slot back
 * so other helpers can run, and takes a slot again before it continues.
 */
export interface HelperSlot {
  /** True while this slot counts against the Host cap. */
  readonly held: boolean
  /** Frees a held slot and marks it not held. No effect when not held. */
  giveBack(): void
  /**
   * Waits FIFO for a free slot and holds it. Rejects with the signal's reason
   * (an AbortError when there is none) when aborted, holding nothing and
   * leaving no waiter behind. Resolves at once when the slot is already held.
   */
  retake(signal: AbortSignal): Promise<void>
  /** Frees the slot only when held. Idempotent. */
  release(): void
}

interface Waiter {
  grant(): void
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

/** Counts helpers running on this Host process. Single-threaded, so no locking. */
export class HelperCapacity {
  private count = 0
  private readonly waiters: Waiter[] = []

  constructor(private readonly max: number = HOST_MAX_RUNNING_HELPERS) {}

  /** Held slots and old-style admissions together. */
  get running(): number {
    return this.count
  }

  /** Admits up to `requested` helpers and returns how many were admitted. */
  admit(requested: number): number {
    return this.take(requested)
  }

  release(): void {
    this.free()
  }

  /** Admits up to `requested` helpers as slots that can be given back. */
  admitSlots(requested: number): HelperSlot[] {
    const granted = this.take(requested)
    return Array.from({ length: granted }, () => this.makeSlot())
  }

  /** Takes free capacity; a waiter, once queued, always has no free capacity ahead of it. */
  private take(requested: number): number {
    const free = this.waiters.length > 0 ? 0 : this.max - this.count
    const granted = Math.max(0, Math.min(Math.floor(requested), free))
    this.count += granted
    return granted
  }

  /** Hands a freed slot to the oldest waiter, else lowers the count. */
  private free(): void {
    const next = this.waiters.shift()
    if (next) {
      next.grant()
      return
    }
    if (this.count > 0) this.count -= 1
  }

  private makeSlot(): HelperSlot {
    let held = true
    const free = (): void => {
      if (!held) return
      held = false
      this.free()
    }
    return {
      get held() {
        return held
      },
      giveBack: free,
      release: free,
      retake: (signal: AbortSignal): Promise<void> => {
        if (held) return Promise.resolve()
        if (signal.aborted) return Promise.reject(abortReason(signal))
        return new Promise<void>((resolve, reject) => {
          const onAbort = (): void => {
            const i = this.waiters.indexOf(waiter)
            if (i >= 0) this.waiters.splice(i, 1)
            reject(abortReason(signal))
          }
          const waiter: Waiter = {
            grant: () => {
              signal.removeEventListener('abort', onAbort)
              held = true
              resolve()
            },
          }
          signal.addEventListener('abort', onAbort, { once: true })
          if (this.count < this.max && this.waiters.length === 0) {
            // A slot is already free: take it now instead of queueing.
            signal.removeEventListener('abort', onAbort)
            this.count += 1
            held = true
            resolve()
            return
          }
          this.waiters.push(waiter)
        })
      },
    }
  }
}

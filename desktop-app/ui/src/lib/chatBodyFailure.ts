/** A body receipt identifies one accepted message source; it grants no presentation access. */
export type ChatBodyReceipt = Readonly<{ messageId: string; source: string }>
export type ChatBodyCapture = Readonly<{ receipt: ChatBodyReceipt | null; revision: number }>

export class ChatBodyFailureOwner {
  private readonly records = new Map<string, { receipt: ChatBodyReceipt; failed: boolean }>()
  private readonly revisions = new Map<string, number>()
  private readonly listeners = new Set<() => void>()
  private snapshot = 0
  private disposed = false
  constructor(private readonly isCurrent: () => boolean) {}
  isLive(): boolean {
    return !this.disposed && this.isCurrent()
  }
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  readonly getSnapshot = (): number => this.snapshot
  private changed(): void {
    this.snapshot += 1
    const errors: unknown[] = []
    for (const listener of [...this.listeners]) {
      if (!this.listeners.has(listener)) continue
      try {
        listener()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'chat body notifications failed')
  }

  capture(messageId: string): ChatBodyCapture | null {
    if (this.disposed || !this.isCurrent()) return null
    return {
      receipt: this.records.get(messageId)?.receipt ?? null,
      revision: this.revisions.get(messageId) ?? 0,
    }
  }

  current(messageId: string, source: string): { receipt: ChatBodyReceipt; failed: boolean } | null {
    if (this.disposed || !this.isCurrent()) return null
    const record = this.records.get(messageId)
    return record?.receipt.source === source ? record : null
  }

  mayPresent(receipt: ChatBodyReceipt, expected: ChatBodyCapture | null): boolean {
    if (!this.isLive()) return false
    const current = this.records.get(receipt.messageId)?.receipt ?? null
    return (
      current === receipt ||
      Boolean(
        expected &&
        current === expected.receipt &&
        (this.revisions.get(receipt.messageId) ?? 0) === expected.revision
      )
    )
  }

  /** Called from committed layout work, never from speculative rendering. */
  commit(receipt: ChatBodyReceipt, expected: ChatBodyCapture | null): boolean {
    if (this.disposed || !this.isCurrent()) return false
    const existing = this.records.get(receipt.messageId)
    if (existing?.receipt === receipt) return true
    if (
      !expected ||
      (existing?.receipt ?? null) !== expected.receipt ||
      (this.revisions.get(receipt.messageId) ?? 0) !== expected.revision
    )
      return false
    this.records.set(receipt.messageId, { receipt, failed: false })
    this.revisions.set(receipt.messageId, expected.revision + 1)
    this.changed()
    return true
  }

  fail(receipt: ChatBodyReceipt): boolean {
    if (this.disposed || !this.isCurrent()) return false
    const record = this.records.get(receipt.messageId)
    if (!record || record.receipt !== receipt) return false
    if (!record.failed) {
      record.failed = true
      this.changed()
    }
    return true
  }

  retireMessage(messageId: string): void {
    this.records.delete(messageId)
    this.revisions.set(messageId, (this.revisions.get(messageId) ?? 0) + 1)
    this.changed()
  }
  dispose(): void {
    this.disposed = true
    this.records.clear()
    this.revisions.clear()
    try {
      this.changed()
    } finally {
      this.listeners.clear()
    }
  }
}

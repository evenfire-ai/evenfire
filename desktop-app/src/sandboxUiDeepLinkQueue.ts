import type { SandboxUiDeepLinkEnvelope, SandboxUiDeepLinkTarget } from './sandboxUiDeepLinks.js'
import { sandboxUiDeepLinkTargetsEqual } from './sandboxUiDeepLinks.js'

export class SandboxUiDeepLinkQueue {
  private readonly pending: SandboxUiQueuedDeepLinkEnvelope[] = []
  private sequence = 0
  private batchStart = 1

  constructor(private readonly maxSize = 20) {}

  list(): SandboxUiQueuedDeepLinkEnvelope[] {
    return [...this.pending]
  }

  enqueue(
    target: SandboxUiDeepLinkTarget,
    userNavigationGenerationAtActivation = 0
  ): SandboxUiQueuedDeepLinkEnvelope {
    if (
      !Number.isSafeInteger(userNavigationGenerationAtActivation) ||
      userNavigationGenerationAtActivation < 0
    ) {
      throw new Error('Invalid App deep-link navigation generation')
    }
    const existingIndex = this.pending.findIndex(
      item => item.id >= this.batchStart && sandboxUiDeepLinkTargetsEqual(item, target)
    )
    if (existingIndex >= 0) {
      return this.pending[existingIndex]!
    }
    const envelope = {
      id: (this.sequence += 1),
      ...target,
      userNavigationGenerationAtActivation,
    }
    this.pending.push(envelope)
    if (this.pending.length > this.maxSize) this.pending.shift()
    return envelope
  }

  acknowledge(id: number): void {
    const index = this.pending.findIndex(item => item.id === id)
    if (index >= 0) this.pending.splice(index, 1)
  }

  /**
   * Returns the id that the next link will have. From here on a link is a new one, also when an
   * equal one from before still waits: `clear` may drop that one and keep this.
   */
  startBatch(): number {
    this.batchStart = this.sequence + 1
    return this.batchStart
  }

  /** Drops the links from before `minimumId`, or all of them, and returns where the kept ones begin. */
  clear(minimumId = this.sequence + 1): number {
    const kept = this.pending.filter(item => item.id >= minimumId)
    this.pending.splice(0, this.pending.length, ...kept)
    return minimumId
  }
}

export type SandboxUiQueuedDeepLinkEnvelope = SandboxUiDeepLinkEnvelope & {
  userNavigationGenerationAtActivation: number
}

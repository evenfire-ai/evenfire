import { HOST_MAX_RUNNING_HELPERS } from './limits'

/** Counts helpers running on this Host process. Single-threaded, so no locking. */
export class HelperCapacity {
  private count = 0

  constructor(private readonly max: number = HOST_MAX_RUNNING_HELPERS) {}

  get running(): number {
    return this.count
  }

  /** Admits up to `requested` helpers and returns how many were admitted. */
  admit(requested: number): number {
    const granted = Math.max(0, Math.min(Math.floor(requested), this.max - this.count))
    this.count += granted
    return granted
  }

  release(): void {
    if (this.count > 0) this.count -= 1
  }
}

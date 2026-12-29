/** One opaque ownership token per admitted observation. */
export type ObservationOwner = Readonly<{ id: symbol }>
export type FollowUpToken = Readonly<{ id: symbol }>
export type DependentFollowUpToken = Readonly<{ id: symbol }>

export type ObservationAdmission =
  | { kind: 'started'; owner: ObservationOwner; coversWatchDemand: boolean }
  | { kind: 'joined'; owner: ObservationOwner }
  | { kind: 'unavailable' }

/**
 * Synchronous slot for one already-admitted editor entry. The caller validates
 * identity, authority, interest and eligibility and assigns monotonically
 * increasing sequence numbers to distinct applicable triggers. This owner does
 * not perform I/O, schedule work, or decide whether a result may be published.
 */
export class EditorObservationCoordinator {
  private attached = true
  private disposed = false
  private owner: ObservationOwner | null = null
  private latestTrigger = -1
  private kept = false
  private followUp: FollowUpToken | null = null
  private dependent: DependentFollowUpToken | null = null

  /** Admit before any async work. A join never consumes a later trigger. */
  begin(): ObservationAdmission {
    if (this.disposed || !this.attached) return { kind: 'unavailable' }
    if (this.owner) return { kind: 'joined', owner: this.owner }
    const owner = Object.freeze({ id: Symbol('editor observation') })
    const coversWatchDemand = this.kept
    this.owner = owner
    this.kept = false
    this.followUp = null
    this.dependent = null
    return { kind: 'started', owner, coversWatchDemand }
  }

  /** Keep one dependent later start without consuming independent watch demand. */
  requestDependentFollowUp(): DependentFollowUpToken | null {
    if (this.disposed || !this.attached || !this.owner || this.dependent) return null
    this.dependent = Object.freeze({ id: Symbol('dependent editor follow-up') })
    return this.dependent
  }

  /** Retiring a dependent waiter must never cancel an independent trigger. */
  cancelDependentFollowUp(token: DependentFollowUpToken): boolean {
    if (this.dependent !== token) return false
    this.dependent = null
    if (!this.kept) this.followUp = null
    return true
  }

  hasWatchFollowUp(token: FollowUpToken): boolean {
    return !this.disposed && this.attached && this.followUp === token && this.kept
  }

  /** Record a distinct, eligible trigger synchronously at ingress. */
  noteTrigger(sequence: number): boolean {
    if (
      this.disposed ||
      !this.attached ||
      !Number.isSafeInteger(sequence) ||
      sequence < 0 ||
      sequence <= this.latestTrigger
    ) {
      return false
    }
    this.latestTrigger = sequence
    this.kept = true
    return true
  }

  /** Only the exact live owner can release its slot and produce a claimable demand. */
  settle(owner: ObservationOwner): { released: boolean; followUp: FollowUpToken | null } {
    if (this.disposed || this.owner !== owner) return { released: false, followUp: null }
    this.owner = null
    this.followUp =
      this.attached && (this.kept || this.dependent)
        ? Object.freeze({ id: Symbol('editor follow-up') })
        : null
    return { released: true, followUp: this.followUp }
  }

  /** Recheck external eligibility, then atomically claim this exact still-pending demand. */
  claimFollowUp(token: FollowUpToken): ObservationAdmission {
    if (
      this.disposed ||
      !this.attached ||
      this.owner ||
      (!this.kept && !this.dependent) ||
      !this.followUp ||
      this.followUp !== token
    ) {
      return { kind: 'unavailable' }
    }
    return this.begin()
  }

  isCurrent(owner: ObservationOwner): boolean {
    return !this.disposed && this.owner === owner
  }

  /** Detachment drops unstarted demand but permits the already-owned observation to settle. */
  detach(): void {
    this.attached = false
    this.kept = false
    this.followUp = null
    this.dependent = null
  }

  attach(): void {
    if (!this.disposed) this.attached = true
  }

  /** A real access or authority fence retires the current owner and its unstarted demand. */
  fence(): void {
    this.owner = null
    this.kept = false
    this.followUp = null
    this.dependent = null
  }

  dispose(): void {
    this.disposed = true
    this.owner = null
    this.kept = false
    this.followUp = null
    this.dependent = null
  }
}

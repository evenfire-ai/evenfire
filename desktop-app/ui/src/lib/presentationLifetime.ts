/** Opaque document-local presentation identity; it does not grant access. */
export type PresentationIdentity = Readonly<{ id: string }>
export type PresentationReceipt = Readonly<{ owner: symbol; fence: number; publication: number }>
export type PresentationSnapshot = Readonly<{ epoch: number; generation: number; account: string }>

/**
 * Local ordering primitive for already-trusted session publications. The caller
 * owns the real session/reset/invalidation seams and surface-specific identities.
 */
export class PresentationLifetime {
  private owner: {
    id: PresentationIdentity
    epoch: number
    account: string
    birthGeneration: number
  } | null = null
  private readonly receiptOwner = Symbol('presentation document')
  private lastKnown: { epoch: number; birthGeneration: number } | null = null
  private fence = 0
  private publication = 0
  private epochFloor = -1
  private epochAccount: string | null = null
  private invalidatedEpoch = -1
  private generationFloor = -1
  private readonly listeners = new Set<() => void>()
  private presentation: symbol | null = null
  private notificationBatch: { changed: boolean; identity: PresentationIdentity | null } | null =
    null

  attachPresentation(token: symbol): () => void {
    this.presentation = token
    return () => {
      if (this.presentation === token) this.presentation = null
    }
  }

  isCurrentPresentation(token: symbol): boolean {
    return this.presentation === token
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Defer outward callbacks during one synchronous cross-owner transition. */
  beginNotificationBatch(): () => () => void {
    if (this.notificationBatch) throw new Error('presentation notification batch already active')
    const batch = { changed: false, identity: null as PresentationIdentity | null }
    this.notificationBatch = batch
    return () => {
      if (this.notificationBatch !== batch) return () => {}
      this.notificationBatch = null
      return () => {
        if (batch.changed && batch.identity === this.current()) this.notifyListeners()
      }
    }
  }

  private changed(): void {
    if (this.notificationBatch) {
      this.notificationBatch.changed = true
      this.notificationBatch.identity = this.current()
      return
    }
    this.notifyListeners()
  }

  private notifyListeners(): void {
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
    if (errors.length > 1)
      throw new AggregateError(errors, 'presentation lifetime notifications failed')
  }

  capture(): PresentationReceipt {
    return Object.freeze({
      owner: this.receiptOwner,
      fence: this.fence,
      publication: this.publication,
    })
  }

  isCurrentReceipt(receipt: PresentationReceipt): boolean {
    return (
      receipt.owner === this.receiptOwner &&
      receipt.fence === this.fence &&
      receipt.publication === this.publication
    )
  }

  readonly current = (): PresentationIdentity | null => {
    return this.owner?.id ?? null
  }

  /** Compare an existing renderer principal with the accepted lifetime; grants no access. */
  matchesCurrentAccount(account: string | null | undefined): boolean {
    return Boolean(account && this.owner?.account === account)
  }

  publish(
    snapshot: PresentationSnapshot,
    receipt: PresentationReceipt
  ): PresentationIdentity | null {
    if (!receipt || receipt.owner !== this.receiptOwner || receipt.fence !== this.fence) return null
    const epochValid = Boolean(
      snapshot && Number.isSafeInteger(snapshot.epoch) && snapshot.epoch >= 0
    )
    const generationValid = Boolean(
      snapshot && Number.isSafeInteger(snapshot.generation) && snapshot.generation >= 0
    )
    const older = Boolean(
      snapshot &&
      ((epochValid && snapshot.epoch < this.epochFloor) ||
        (generationValid && snapshot.generation < this.generationFloor))
    )
    if (
      !snapshot ||
      typeof snapshot.account !== 'string' ||
      !snapshot.account ||
      !epochValid ||
      !generationValid
    ) {
      if (!older && receipt.publication === this.publication) this.publication += 1
      return null
    }
    if (
      snapshot.epoch < this.epochFloor ||
      snapshot.epoch <= this.invalidatedEpoch ||
      snapshot.generation < this.generationFloor
    )
      return null
    if (snapshot.epoch === this.epochFloor && this.epochAccount !== snapshot.account) return null
    const current = this.owner
    if (current && snapshot.epoch === current.epoch && snapshot.account !== current.account)
      return null
    const ownerChanged = !current || snapshot.epoch > current.epoch
    if (ownerChanged && receipt.publication !== this.publication) return null
    if (ownerChanged) {
      let id: string
      try {
        id = crypto.randomUUID()
      } catch (error) {
        if (current) {
          this.fence += 1
          this.owner = null
          this.invalidatedEpoch = Math.max(this.invalidatedEpoch, current.epoch)
        }
        if (snapshot.epoch > this.epochFloor) {
          this.epochFloor = snapshot.epoch
          this.epochAccount = snapshot.account
        }
        this.generationFloor = Math.max(this.generationFloor, snapshot.generation)
        this.lastKnown = { epoch: snapshot.epoch, birthGeneration: snapshot.generation }
        this.publication += 1
        if (current) {
          try {
            this.changed()
          } catch (notifyError) {
            throw new AggregateError(
              [error, notifyError],
              'presentation replacement retirement failed'
            )
          }
        }
        throw error
      }
      if (current) this.fence += 1
      this.owner = {
        id: Object.freeze({ id }),
        epoch: snapshot.epoch,
        account: snapshot.account,
        birthGeneration: snapshot.generation,
      }
      this.lastKnown = { epoch: snapshot.epoch, birthGeneration: snapshot.generation }
    }
    if (snapshot.epoch > this.epochFloor) {
      this.epochFloor = snapshot.epoch
      this.epochAccount = snapshot.account
    }
    this.generationFloor = Math.max(this.generationFloor, snapshot.generation)
    this.publication += 1
    const result = this.owner!.id
    if (ownerChanged) this.changed()
    return this.owner?.id === result ? result : null
  }

  publishSignedOut(receipt: PresentationReceipt, generation: number): void {
    if (
      !receipt ||
      receipt.owner !== this.receiptOwner ||
      receipt.fence !== this.fence ||
      receipt.publication !== this.publication
    )
      return
    if (!Number.isSafeInteger(generation) || generation < 0) {
      this.publication += 1
      return
    }
    if (generation < this.generationFloor) return
    this.generationFloor = Math.max(this.generationFloor, generation)
    if (this.lastKnown)
      this.invalidatedEpoch = Math.max(this.invalidatedEpoch, this.lastKnown.epoch)
    this.reset()
  }

  invalidate(generation: number): void {
    this.prepareInvalidation(generation)?.()
  }

  /** Fence first without outward callbacks; the returned notification is separately guarded. */
  prepareInvalidation(generation: number): (() => void) | null {
    if (!Number.isSafeInteger(generation) || generation < 0) return null
    this.generationFloor = Math.max(this.generationFloor, generation)
    if (this.lastKnown && generation > this.lastKnown.birthGeneration) {
      this.invalidatedEpoch = Math.max(this.invalidatedEpoch, this.lastKnown.epoch)
      if (this.owner) {
        this.fence += 1
        this.owner = null
        const fence = this.fence
        const publication = this.publication
        return () => {
          if (!this.owner && this.fence === fence && this.publication === publication)
            this.changed()
        }
      }
    }
    return null
  }

  reset(): void {
    this.fence += 1
    const hadOwner = this.owner !== null
    this.owner = null
    if (hadOwner) this.changed()
  }
}

const documentLifetimes = new WeakMap<Document, PresentationLifetime>()

/** A document, not a React mount or editor service, owns this local fence. */
export function presentationLifetimeFor(document: Document): PresentationLifetime {
  let lifetime = documentLifetimes.get(document)
  if (!lifetime) {
    lifetime = new PresentationLifetime()
    documentLifetimes.set(document, lifetime)
  }
  return lifetime
}

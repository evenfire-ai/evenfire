/** Local presentation identities; none grants access or fetches content. */
export type ArtifactPresentationClaim = Readonly<{ message: string; host: string; name: string }>
export type ArtifactReadReceipt = Readonly<{ claim: ArtifactPresentationClaim }>
export type ArtifactSourceReceipt = Readonly<{ claim: ArtifactPresentationClaim }>
export type ArtifactCatalogItem = {
  name: string
  format: string
  sizeBytes: number
  createdAt: string
}
type RecordValue = {
  claim: ArtifactPresentationClaim
  source: string | null
  blocked: string | null
  failed: boolean
  read: ArtifactReadReceipt | null
  revision: ArtifactSourceReceipt | null
}

/** One conversation incarnation owns the live records above message rendering. */
export class ArtifactPresentationOwner {
  private readonly records = new Map<ArtifactPresentationClaim, RecordValue>()
  private readonly catalogs = new Map<
    string,
    { content: string; items: ArtifactCatalogItem[]; unavailable: boolean }
  >()
  private readonly sources = new Map<string, string>()
  private readonly listeners = new Set<() => void>()
  private revision = 0
  private disposed = false
  constructor(private readonly isCurrent: () => boolean = () => true) {}
  private live(): boolean {
    return !this.disposed && this.isCurrent()
  }
  isLive(): boolean {
    return this.live()
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  readonly getSnapshot = (): number => this.revision
  private changed(): void {
    this.revision += 1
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
      throw new AggregateError(errors, 'artifact presentation notifications failed')
  }
  private catalogKey(message: string, host: string): string {
    return JSON.stringify([message, host])
  }
  private sourceKey(message: string, host: string, name: string): string {
    return JSON.stringify([message, host, name])
  }
  cachedSource(message: string, host: string, name: string): string | null {
    return this.live() ? (this.sources.get(this.sourceKey(message, host, name)) ?? null) : null
  }
  catalog(message: string, host: string, content: string) {
    const catalog = this.catalogs.get(this.catalogKey(message, host))
    return this.live() && catalog?.content === content ? catalog : null
  }
  setCatalog(
    message: string,
    host: string,
    content: string,
    items: ArtifactCatalogItem[],
    unavailable: boolean
  ): void {
    if (!this.live()) return
    this.catalogs.set(this.catalogKey(message, host), { content, items, unavailable })
  }

  current(message: string, host: string, name: string): Readonly<RecordValue> | null {
    if (!this.live()) return null
    for (const record of this.records.values()) {
      if (
        record.claim.message === message &&
        record.claim.host === host &&
        record.claim.name === name
      )
        return { ...record }
    }
    return null
  }

  open(message: string, host: string, name: string): ArtifactPresentationClaim {
    if (!this.live()) throw new Error('artifact presentation owner retired')
    const current = this.current(message, host, name)
    if (current) return current.claim
    const claim = Object.freeze({ message, host, name })
    this.records.set(claim, {
      claim,
      source: null,
      blocked: null,
      failed: false,
      read: null,
      revision: null,
    })
    this.changed()
    return claim
  }

  beginRead(claim: ArtifactPresentationClaim): ArtifactReadReceipt | null {
    const record = this.live() ? this.records.get(claim) : undefined
    if (!record) return null
    return (record.read = Object.freeze({ claim }))
  }

  accept(read: ArtifactReadReceipt, source: string): ArtifactSourceReceipt | null {
    const record = this.live() ? this.records.get(read.claim) : undefined
    if (!record || record.read !== read) return null
    record.read = null
    record.blocked = null
    if (record.source !== source || !record.revision) {
      record.source = source
      record.failed = false
      record.revision = Object.freeze({ claim: record.claim })
    }
    this.sources.set(
      this.sourceKey(record.claim.message, record.claim.host, record.claim.name),
      source
    )
    this.changed()
    return record.revision
  }

  block(read: ArtifactReadReceipt, message: string): boolean {
    const record = this.live() ? this.records.get(read.claim) : undefined
    if (!record || record.read !== read) return false
    record.read = null
    record.blocked = message
    this.changed()
    return true
  }

  fail(revision: ArtifactSourceReceipt): boolean {
    const record = this.live() ? this.records.get(revision.claim) : undefined
    if (!record || record.revision !== revision) return false
    record.failed = true
    this.changed()
    return true
  }

  hide(claim: ArtifactPresentationClaim): boolean {
    const removed = this.live() && this.records.delete(claim)
    if (removed) this.changed()
    return removed
  }

  retireMessage(message: string): void {
    let changed = false
    for (const claim of this.records.keys()) {
      if (claim.message === message) {
        this.records.delete(claim)
        changed = true
      }
    }
    for (const key of this.catalogs.keys())
      if (JSON.parse(key)[0] === message) this.catalogs.delete(key)
    for (const key of this.sources.keys())
      if (JSON.parse(key)[0] === message) this.sources.delete(key)
    if (changed) this.changed()
  }

  retainNames(message: string, host: string, names: readonly string[]): void {
    const retained = new Set(names.map(name => name.toLowerCase()))
    let changed = false
    for (const claim of this.records.keys()) {
      if (
        claim.message === message &&
        claim.host === host &&
        !retained.has(claim.name.toLowerCase())
      ) {
        this.records.delete(claim)
        changed = true
      }
    }
    for (const key of this.sources.keys()) {
      const [entryMessage, entryHost, name] = JSON.parse(key) as [string, string, string]
      if (entryMessage === message && entryHost === host && !retained.has(name.toLowerCase()))
        this.sources.delete(key)
    }
    if (changed) this.changed()
  }

  dispose(): void {
    this.disposed = true
    this.records.clear()
    this.catalogs.clear()
    this.sources.clear()
    try {
      this.changed()
    } finally {
      this.listeners.clear()
    }
  }
}

import type {
  EditorAdmission,
  EditorCandidate,
  EditorEntry,
  EditorResourceKey,
} from './registry.types'

type Pending = { stamp: number; key?: string; admitting: boolean }

/**
 * One instance belongs to one renderer document's workspace incarnation. The
 * caller validates the immutable account/service workspace fence and the
 * navigation intent at admission; this registry never supplies authority.
 */
export class EditorRegistry<T> {
  constructor(readonly workspaceId: string) {
    if (!workspaceId) throw new Error('invalid editor workspace incarnation')
  }
  private admissionGate: (() => boolean) | null = null
  private sequence = 0
  private disposed = false
  private readonly pending = new Map<symbol, Pending>()
  private readonly retirements = new Map<string, number>()
  private readonly entries = new Map<string, EditorEntry<T>>()

  private keyOf(key: EditorResourceKey): string {
    return JSON.stringify([key.drive, key.resourceId])
  }

  begin(): EditorCandidate | null {
    if (this.disposed || (this.admissionGate && !this.admissionGate())) return null
    const candidate = Object.freeze({ id: Symbol('editor candidate') })
    this.pending.set(candidate.id, { stamp: ++this.sequence, admitting: false })
    return candidate
  }

  /** Text-free liveness check for an exact pending candidate after reentrant callbacks. */
  isPending(candidate: EditorCandidate): boolean {
    return (
      !this.disposed &&
      (!this.admissionGate || this.admissionGate()) &&
      this.pending.has(candidate.id)
    )
  }

  /** Restrictive gate owned by the enclosing document; never authorizes work. */
  bindAdmissionGate(gate: () => boolean): void {
    if (this.admissionGate) throw new Error('registry already bound to a document')
    this.admissionGate = gate
  }

  /** Fence pre-purge candidates while retaining admitted entries and drafts. */
  fenceCandidates(): void {
    this.pending.clear()
    this.retirements.clear()
  }

  /** Bind a resolved canonical key without granting admission or authority. */
  resolveCandidate(candidate: EditorCandidate, key: EditorResourceKey): boolean {
    const pending = this.pending.get(candidate.id)
    if (
      this.disposed ||
      (this.admissionGate && !this.admissionGate()) ||
      !pending ||
      pending.admitting
    )
      return false
    const canonical = this.keyOf(key)
    if (pending.key !== undefined && pending.key !== canonical) return false
    pending.key = canonical
    this.pruneRetirements()
    return true
  }

  /** Recheck the caller's authority and navigation predicate before publication. */
  admit(
    candidate: EditorCandidate,
    key: EditorResourceKey,
    isCurrent: () => boolean,
    create: () => T
  ): EditorAdmission<T> {
    const pending = this.pending.get(candidate.id)
    const canonical = this.keyOf(key)
    if (!pending || pending.admitting || !this.resolveCandidate(candidate, key))
      return { kind: 'obsolete' }
    pending.admitting = true
    const eligible = () => {
      const current = isCurrent()
      const retiredAt = this.retirements.get(canonical)
      return (
        current &&
        !this.disposed &&
        (!this.admissionGate || this.admissionGate()) &&
        this.pending.get(candidate.id) === pending &&
        (retiredAt === undefined || pending.stamp > retiredAt)
      )
    }
    try {
      if (!eligible()) return { kind: 'obsolete' }
      const existing = this.entries.get(canonical)
      if (existing) return { kind: 'admitted', entry: existing, created: false }
      const value = create()
      if (!eligible()) return { kind: 'obsolete' }
      const installed = this.entries.get(canonical)
      if (installed) return { kind: 'admitted', entry: installed, created: false }
      const entry = Object.freeze({
        id: crypto.randomUUID(),
        workspaceId: this.workspaceId,
        key: Object.freeze({ ...key }),
        value,
      })
      this.entries.set(canonical, entry)
      return { kind: 'admitted', entry, created: true }
    } finally {
      if (this.pending.get(candidate.id) === pending) this.pending.delete(candidate.id)
      this.pruneRetirements()
    }
  }

  cancel(candidate: EditorCandidate): void {
    this.pending.delete(candidate.id)
    this.pruneRetirements()
  }

  get(key: EditorResourceKey): EditorEntry<T> | undefined {
    return this.disposed ? undefined : this.entries.get(this.keyOf(key))
  }

  /** Resolve a tab's opaque identity only within its original live workspace. */
  getById(workspaceId: string, entryId: string): EditorEntry<T> | undefined {
    if (this.disposed || workspaceId !== this.workspaceId) return undefined
    return [...this.entries.values()].find(entry => entry.id === entryId)
  }

  /** Retire only the exact live incarnation after a committed clean removal. */
  retire(entry: EditorEntry<T>): boolean {
    if (this.disposed) return false
    const canonical = this.keyOf(entry.key)
    if (this.entries.get(canonical) !== entry) return false
    this.entries.delete(canonical)
    this.retirements.set(canonical, ++this.sequence)
    this.pruneRetirements()
    return true
  }

  isLive(entry: EditorEntry<T>): boolean {
    return !this.disposed && this.entries.get(this.keyOf(entry.key)) === entry
  }

  dispose(): void {
    this.disposed = true
    this.pending.clear()
    this.retirements.clear()
    this.entries.clear()
  }

  private pruneRetirements(): void {
    for (const [key, retirement] of this.retirements) {
      if (
        ![...this.pending.values()].some(
          p => p.stamp < retirement && (p.key === undefined || p.key === key)
        )
      ) {
        this.retirements.delete(key)
      }
    }
  }
}

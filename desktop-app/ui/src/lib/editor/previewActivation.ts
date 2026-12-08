type Source = { kind: 'concealed' } | { kind: 'visible'; text: string; revision: number }
type Preview = Readonly<{ kind: 'preview'; token: object; text: string; revision: number }>
type Failed = Readonly<{ kind: 'failed'; revision: number }>
type Projection = { kind: 'concealed' } | { kind: 'edit' } | Preview | Failed

/**
 * Local presentation state only. The host supplies a current authorized source,
 * the deliberate-action checks (including size, composition and mount), and a
 * monotone interaction revision advanced synchronously for their transitions.
 * This owner cannot establish read authority or make a source eligible.
 */
export class EditorPreviewActivation {
  private active: Preview | Failed | null = null
  private failedRevision: number | null = null
  private transition = Symbol('preview transition')
  private retired = false

  constructor(
    private readonly source: () => Source,
    private readonly canActivate: () => boolean,
    private readonly interactionRevision: () => number
  ) {}

  activate(): 'started' | 'already_active' | 'failed_revision' | 'unavailable' {
    if (this.retired) return 'unavailable'
    const transition = (this.transition = Symbol('preview action'))
    const interaction = this.interactionRevision()
    const source = this.source()
    if (
      !Number.isSafeInteger(interaction) ||
      interaction < 0 ||
      source.kind !== 'visible' ||
      !Number.isSafeInteger(source.revision) ||
      source.revision < 0 ||
      !this.canActivate()
    )
      return 'unavailable'
    const after = this.source()
    if (
      after.kind !== 'visible' ||
      after.revision !== source.revision ||
      after.text !== source.text ||
      this.interactionRevision() !== interaction ||
      this.transition !== transition
    )
      return 'unavailable'
    if (this.active?.revision === source.revision) return 'already_active'
    if (this.failedRevision === source.revision) {
      this.active = Object.freeze({ kind: 'failed', revision: source.revision })
      return 'failed_revision'
    }
    this.active = Object.freeze({
      kind: 'preview',
      token: Object.freeze({}),
      text: source.text,
      revision: source.revision,
    })
    return 'started'
  }

  /** Project only the same current authorized revision; never expose a stale body or status. */
  project(): Projection {
    if (this.retired) return { kind: 'concealed' }
    const transition = this.transition
    const interaction = this.interactionRevision()
    const source = this.source()
    if (!Number.isSafeInteger(interaction) || interaction < 0 || source.kind !== 'visible')
      return { kind: 'concealed' }
    const active = this.active
    if (this.interactionRevision() !== interaction || this.transition !== transition)
      return { kind: 'concealed' }
    if (
      !active ||
      active.revision !== source.revision ||
      (active.kind === 'preview' && active.text !== source.text)
    )
      return { kind: 'edit' }
    return active
  }

  /** A boundary reports only its exact still-current activation. */
  fail(token: object): boolean {
    const active = this.active
    const projection = this.project()
    if (!active || active.kind !== 'preview' || active.token !== token || projection !== active)
      return false
    this.transition = Symbol('preview failure')
    this.failedRevision = active.revision
    this.active = Object.freeze({ kind: 'failed', revision: active.revision })
    return true
  }

  edit(): void {
    this.transition = Symbol('preview edit')
    this.active = null
  }

  /** Called synchronously as part of a newly accepted text mutation. */
  acceptedRevision(revision: number): void {
    this.transition = Symbol('preview input')
    this.active = null
    if (this.failedRevision !== revision) this.failedRevision = null
  }

  /** Called on concealment, retirement or loss of the current presentation. */
  presentationLost(): void {
    this.transition = Symbol('preview presentation loss')
    this.active = null
  }

  /** Permanently retire this state with its exact editor entry incarnation. */
  retire(): void {
    this.transition = Symbol('preview retirement')
    this.retired = true
    this.active = null
    this.failedRevision = null
  }
}

import { type CoherentDraftContent, type Draft, sameEditorBytes } from './draft'

/** A local observation identity; this value alone never grants overwrite authority. */
export type OverwriteChoice = Readonly<CoherentDraftContent>
const choices = new WeakMap<OverwriteChoice, object>()

/** Caller must first establish the exact current deliberate decision and its authority. */
export function chooseObservedVersion(
  owner: object,
  draft: Draft,
  candidate: CoherentDraftContent
): OverwriteChoice | null {
  const observed = draft.observation
  if (
    !owner ||
    (typeof owner !== 'object' && typeof owner !== 'function') ||
    !observed ||
    !candidate ||
    !Number.isSafeInteger(candidate.version) ||
    candidate.version < 0 ||
    typeof candidate.text !== 'string' ||
    !candidate.codec ||
    typeof candidate.codec.bom !== 'boolean' ||
    (candidate.codec.newline !== 'lf' && candidate.codec.newline !== 'crlf') ||
    candidate.version !== draft.verifiedFloor ||
    candidate.version !== observed.version ||
    !sameEditorBytes(candidate, observed)
  )
    return null
  const choice = Object.freeze({ ...observed, codec: Object.freeze({ ...observed.codec }) })
  choices.set(choice, owner)
  return choice
}

/** Local edits preserve a choice; any newer or distinct coherent observation does not. */
export function currentChoice(owner: object, draft: Draft, choice: OverwriteChoice): boolean {
  const observed = draft.observation
  return Boolean(
    owner &&
    (typeof owner === 'object' || typeof owner === 'function') &&
    choice &&
    choices.has(choice) &&
    choices.get(choice) === owner &&
    observed &&
    choice.version === draft.verifiedFloor &&
    observed.version === choice.version &&
    sameEditorBytes(observed, choice)
  )
}

/** Local choice identity; callers still own deliberate gesture, current authority and lifecycle. */
export class EditorChoiceOwner {
  private choice: OverwriteChoice | null = null
  private floor = -1
  private disposed = false

  constructor(private readonly entry: object) {}

  private clear(): void {
    if (this.choice) choices.delete(this.choice)
    this.choice = null
  }

  private observe(draft: Draft): boolean {
    if (
      this.disposed ||
      !draft ||
      !Number.isSafeInteger(draft.verifiedFloor) ||
      draft.verifiedFloor < 0 ||
      draft.verifiedFloor < this.floor
    )
      return false
    this.floor = draft.verifiedFloor
    if (this.choice && !currentChoice(this.entry, draft, this.choice)) this.clear()
    return true
  }

  choose(draft: Draft, candidate: CoherentDraftContent): OverwriteChoice | null {
    if (!this.observe(draft)) return null
    const choice = chooseObservedVersion(this.entry, draft, candidate)
    if (
      choice &&
      this.choice &&
      choice.version === this.choice.version &&
      sameEditorBytes(choice, this.choice)
    ) {
      choices.delete(choice)
      return this.choice
    }
    if (choice) {
      this.clear()
      this.choice = choice
    }
    return choice
  }

  current(draft: Draft): OverwriteChoice | null {
    return this.observe(draft) ? this.choice : null
  }

  /** Text-free eligibility callers may inspect without mutating choice state. */
  peek(draft: Draft): OverwriteChoice | null {
    return !this.disposed && this.choice && currentChoice(this.entry, draft, this.choice)
      ? this.choice
      : null
  }

  revoke(choice: OverwriteChoice): boolean {
    if (this.disposed || this.choice !== choice) return false
    this.clear()
    return true
  }

  dispose(): void {
    this.clear()
    this.disposed = true
  }
}

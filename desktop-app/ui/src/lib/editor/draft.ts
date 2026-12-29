/** Immutable local values; this module does not grant access or overwrite consent. */
export type DraftCodec = Readonly<{ bom: boolean; newline: 'lf' | 'crlf' }>
export type CoherentDraftContent = Readonly<{ text: string; codec: DraftCodec; version: number }>
export type SentDraftSnapshot = Readonly<{ text: string; codec: DraftCodec; ifMatch: number }>
export type Draft = Readonly<{
  text: string
  revision: number
  base: CoherentDraftContent
  observation: CoherentDraftContent | null
  verifiedFloor: number
}>

function validText(text: unknown): text is string {
  return typeof text === 'string' && !text.includes('\r')
}
function validCodec(codec: DraftCodec): boolean {
  return Boolean(
    codec && typeof codec.bom === 'boolean' && (codec.newline === 'lf' || codec.newline === 'crlf')
  )
}
function validVersion(version: number): boolean {
  return Number.isSafeInteger(version) && version >= 0
}
function validContent(content: CoherentDraftContent): boolean {
  return Boolean(
    content && validText(content.text) && validCodec(content.codec) && validVersion(content.version)
  )
}
function copy(content: CoherentDraftContent): CoherentDraftContent {
  return { ...content, codec: { ...content.codec } }
}
export function sameEditorBytes(left: CoherentDraftContent, right: CoherentDraftContent): boolean {
  return (
    left.text === right.text &&
    left.codec.bom === right.codec.bom &&
    (left.codec.newline === right.codec.newline || !left.text.includes('\n'))
  )
}

/** Caller must supply an already-authorized initial coherent observation. */
export function createDraft(base: CoherentDraftContent): Draft {
  if (!validContent(base)) throw new Error('invalid editor base')
  return {
    text: base.text,
    revision: 0,
    base: copy(base),
    observation: null,
    verifiedFloor: base.version,
  }
}

/** Caller owns input normalization, selection and IME; only accepted LF text enters here. */
export function editDraft(draft: Draft, text: string): Draft {
  if (!validText(text)) throw new Error('invalid editor text')
  if (text === draft.text) return draft
  if (!Number.isSafeInteger(draft.revision + 1)) throw new Error('editor revision exhausted')
  return { ...draft, text, revision: draft.revision + 1 }
}

/**
 * Record only a caller-proven current coherent observation. Never replace draft/base or
 * decide access, choice, Reload or equal-byte reconciliation here.
 */
export function observeDraft(
  draft: Draft,
  observation: CoherentDraftContent
): { kind: 'observed'; draft: Draft } | { kind: 'stale' | 'contradictory' | 'invalid' } {
  if (!validContent(observation)) return { kind: 'invalid' }
  if (observation.version < draft.verifiedFloor) return { kind: 'stale' }
  for (const prior of [draft.base, draft.observation]) {
    if (prior && prior.version === observation.version && !sameEditorBytes(prior, observation))
      return { kind: 'contradictory' }
  }
  return {
    kind: 'observed',
    draft: {
      ...draft,
      observation: copy(observation),
      verifiedFloor: Math.max(draft.verifiedFloor, observation.version),
    },
  }
}

/**
 * Caller must establish exact live workspace, entry, attempt, original-route evidence
 * and successful attribution before invoking. Never alters current text or access.
 */
export function recordAttributedSave(
  draft: Draft,
  sent: SentDraftSnapshot,
  version: number
): { kind: 'recorded'; draft: Draft } | { kind: 'stale' | 'contradictory' | 'invalid' } {
  if (
    !sent ||
    !validText(sent.text) ||
    !validCodec(sent.codec) ||
    !validVersion(sent.ifMatch) ||
    !validVersion(version) ||
    version !== sent.ifMatch + 1
  )
    return { kind: 'invalid' }
  if (version < draft.base.version) return { kind: 'stale' }
  const saved = { text: sent.text, codec: sent.codec, version }
  for (const prior of [draft.base, draft.observation]) {
    if (prior && prior.version === version && !sameEditorBytes(prior, saved))
      return { kind: 'contradictory' }
  }
  return {
    kind: 'recorded',
    draft: { ...draft, base: copy(saved), verifiedFloor: Math.max(draft.verifiedFloor, version) },
  }
}

/**
 * Reconcile an already accepted coherent observation with a sent snapshot.
 * The caller must separately establish current authorization, observation start
 * ordering, the original Save budget and exact attempt ownership. Equality is
 * byte equality, not proof that this invocation authored the observed bytes.
 */
export function reconcileVerifiedSave(
  draft: Draft,
  sent: SentDraftSnapshot,
  observation: CoherentDraftContent
): { kind: 'reconciled'; draft: Draft } | { kind: 'unusable' } {
  if (
    !sent ||
    !validText(sent.text) ||
    !validCodec(sent.codec) ||
    !validVersion(sent.ifMatch) ||
    !validContent(observation) ||
    !draft.observation ||
    observation.version <= sent.ifMatch ||
    observation.version < draft.base.version ||
    observation.version !== draft.verifiedFloor ||
    draft.observation.version !== observation.version ||
    !sameEditorBytes(draft.observation, observation) ||
    !sameEditorBytes(
      { text: sent.text, codec: sent.codec, version: observation.version },
      observation
    )
  ) {
    return { kind: 'unusable' }
  }
  // Decoding newline-free bytes defaults to LF; retain the sent codec so later
  // accepted edits do not silently change their line-ending serialization.
  return {
    kind: 'reconciled',
    draft: { ...draft, base: copy({ ...observation, codec: sent.codec }) },
  }
}

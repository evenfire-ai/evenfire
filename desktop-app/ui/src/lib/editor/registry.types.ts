/** Stable resource identity returned by the authenticated candidate resolve. */
export type EditorResourceKey = Readonly<{ drive: string; resourceId: string }>

/** Opaque identities are local to one renderer document and one registry lifetime. */
export type EditorCandidate = Readonly<{ id: symbol }>
export type EditorEntry<T> = Readonly<{
  id: string
  workspaceId: string
  key: EditorResourceKey
  value: T
}>
export type EditorAdmission<T> =
  | { kind: 'admitted'; entry: EditorEntry<T>; created: boolean }
  | { kind: 'obsolete' }

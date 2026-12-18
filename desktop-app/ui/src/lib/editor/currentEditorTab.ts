type EditorTabTarget = {
  kind: string
  id: string
  editor?: { workspaceIncarnation?: string; entryIncarnation?: string }
}

type EditorTabSnapshot = { tabs: readonly EditorTabTarget[]; activeTabId: string | null }

/** Revalidate the exact navigation snapshot after callback-capable visibility checks. */
export function isCurrentEditorTab<T extends EditorTabSnapshot>(input: {
  readSnapshot(): T
  isTargetActive(snapshot: T): boolean
  navigationIntent: number
  isNavigationIntentCurrent(sequence: number): boolean
  isRouteCurrent(): boolean
  isBindingCurrent(): boolean
  isVisible(): boolean
}): boolean {
  const snapshot = input.readSnapshot()
  const currentBefore = () =>
    input.isTargetActive(snapshot) &&
    input.isNavigationIntentCurrent(input.navigationIntent) &&
    input.isRouteCurrent() &&
    input.isBindingCurrent()
  if (!currentBefore() || !input.isVisible()) return false
  return input.readSnapshot() === snapshot && currentBefore()
}

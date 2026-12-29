export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!navigator.clipboard) return false
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

/**
 * Copy text that is still being fetched. Safari only allows a clipboard write
 * that starts inside the user gesture, so awaiting a request and then calling
 * writeText is rejected there. A ClipboardItem accepts the pending value and
 * starts the write immediately; writeText remains the fallback where
 * ClipboardItem is missing. Rejects when the write fails.
 */
export async function copyPendingTextToClipboard(text: Promise<string>): Promise<void> {
  if (typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard?.write === 'function') {
    const blob = text.then(value => new Blob([value], { type: 'text/plain' }))
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
    return
  }
  await navigator.clipboard.writeText(await text)
}

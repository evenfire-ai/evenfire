import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyPendingTextToClipboard } from '@lib/clipboard'

class FakeClipboardItem {
  constructor(readonly items: Record<string, Promise<Blob>>) {}
}

function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob)
  })
}

describe('copyPendingTextToClipboard', () => {
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')

  afterEach(() => {
    vi.unstubAllGlobals()
    if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
    else delete (navigator as { clipboard?: unknown }).clipboard
  })

  it('starts the clipboard write before the text resolves when ClipboardItem exists', async () => {
    vi.stubGlobal('ClipboardItem', FakeClipboardItem)
    const write = vi.fn(async (_items: FakeClipboardItem[]) => undefined)
    const writeText = vi.fn(async (_text: string) => undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { write, writeText },
    })
    let resolveText: (value: string) => void = () => undefined
    const text = new Promise<string>(resolve => {
      resolveText = resolve
    })

    const copying = copyPendingTextToClipboard(text)

    // The write is issued synchronously, inside the gesture, with the value pending.
    expect(write).toHaveBeenCalledTimes(1)
    resolveText('https://profile.example.test/open/files?uri=x')
    await copying
    const [item] = write.mock.calls[0]![0]
    expect(await readBlob(await item!.items['text/plain']!)).toBe(
      'https://profile.example.test/open/files?uri=x'
    )
    expect(writeText).not.toHaveBeenCalled()
  })

  it('falls back to writeText with the resolved text without ClipboardItem', async () => {
    const writeText = vi.fn(async (_text: string) => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })

    await copyPendingTextToClipboard(Promise.resolve('gfs://main/abc'))

    expect(writeText).toHaveBeenCalledWith('gfs://main/abc')
  })

  it('rejects when the clipboard refuses the write', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async () => Promise.reject(new Error('NotAllowedError'))) },
    })

    await expect(copyPendingTextToClipboard(Promise.resolve('x'))).rejects.toThrow()
  })
})

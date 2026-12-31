/** What the main window can do for its document. `main.ts` supplies it, so nothing here needs Electron. */
export interface ReplaceableWindow {
  isLoading(): boolean
  reload(): void
  /** Changes with every document. */
  documentToken(): string | null
}

/**
 * The document of the main window: whether it can receive messages, and its replacement.
 *
 * - `idle`: nothing pending.
 * - `waiting`: a load is running. Reloading over the first one rejects `loadURL`, and `createWindow`
 *   then destroys the window, so the reload waits for the load to stop.
 * - `reloading`: the reload was asked for and its document has not arrived.
 */
export class MainWindowDocument {
  private window: ReplaceableWindow | null = null
  private replacement: 'idle' | 'waiting' | 'reloading' = 'idle'
  private ready = false

  attach(window: ReplaceableWindow): void {
    this.window = window
    this.reset()
  }

  /** Ignored for a window that another one has already taken the place of. */
  detach(window: ReplaceableWindow): void {
    if (this.window !== window) return
    this.window = null
    this.reset()
  }

  /** Whoever asks while a replacement is pending shares it. */
  replace(): void {
    if (!this.window) return
    this.ready = false
    if (this.replacement !== 'idle') return
    if (this.window.isLoading()) this.replacement = 'waiting'
    else this.reload()
  }

  /** A new document took the place of the previous one. */
  onCommitted(): void {
    this.ready = false
    if (this.replacement === 'reloading') this.replacement = 'idle'
  }

  onLoadStopped(): void {
    if (this.replacement === 'waiting') this.reload()
    // The reload failed or its renderer crashed: nothing is pending, and whoever asks next may try again.
    else this.replacement = 'idle'
  }

  /** The renderer process is gone, and with it any document it had. */
  onProcessGone(options: { restart: boolean }): void {
    this.ready = false
    if (options.restart) this.replace()
  }

  /**
   * The document says that it can receive messages. Refused to one that is about to be replaced or
   * was already: a message to it would be lost.
   */
  onReady(documentToken: string | null): boolean {
    if (!this.window || this.replacement !== 'idle') return false
    if (documentToken === null || documentToken !== this.window.documentToken()) return false
    this.ready = true
    return true
  }

  isReady(): boolean {
    return this.ready
  }

  /**
   * A document that refuses to unload would stay, and it says only once that it is ready: nothing
   * would reach the window again.
   */
  ignoresUnloadVeto(): boolean {
    return this.replacement === 'reloading'
  }

  private reload(): void {
    this.replacement = 'reloading'
    this.window?.reload()
  }

  private reset(): void {
    this.replacement = 'idle'
    this.ready = false
  }
}

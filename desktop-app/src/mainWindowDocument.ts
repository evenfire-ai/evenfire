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
  /**
   * The exits from a session that were asked for and are not over. Each one takes away only itself:
   * one that does not happen says nothing of another that waits behind it. They outlive the window,
   * because any document that boots meanwhile has to go too.
   */
  private readonly exits = new Set<object>()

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

  /** From here on, what arrives is for the next document. `calledOff` answers whether this one stays. */
  beginExit(): { isOpen(): boolean; done(): void; calledOff(): boolean } {
    const exit = {}
    this.exits.add(exit)
    return {
      isOpen: () => this.exits.has(exit),
      done: () => {
        if (this.exits.delete(exit)) this.replace()
      },
      calledOff: () => this.exits.delete(exit) && !this.isBeingReplaced(),
    }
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
    return this.ready && this.exits.size === 0
  }

  isLeaving(): boolean {
    return this.exits.size > 0
  }

  /** The document is about to go: nothing may begin for it that the next one would not know of. */
  isBeingReplaced(): boolean {
    return this.isLeaving() || this.replacement !== 'idle'
  }

  /**
   * A document that refuses to unload would stay, and it says only once that it is ready: nothing
   * would reach the window again. Nor can it keep the window open once an exit was asked for: it is
   * covered, so the user could not save what it holds.
   */
  ignoresUnloadVeto(): boolean {
    return this.isBeingReplaced()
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

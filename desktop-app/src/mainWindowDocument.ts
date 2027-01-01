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
 * - `reloading`: the reload was asked for and its document has not arrived, or refused to go.
 */
export class MainWindowDocument {
  private window: ReplaceableWindow | null = null
  private replacement: 'idle' | 'waiting' | 'reloading' = 'idle'
  /** The replacement is given up if the document refuses to unload. */
  private mayStay = false
  /** The document said that it can receive messages, which it does only once. */
  private announced = false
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
    this.mayStay = false
    this.begin()
  }

  /**
   * What this document shows is no longer so, and nobody told it: the one that asked for the change is
   * gone. No session ended, so text that the user has not saved keeps the document.
   */
  refresh(): void {
    if (this.replacement === 'idle') this.mayStay = true
    this.begin()
  }

  /** The document refused to unload, and it stays. Answers what wanted it gone. */
  onUnloadVetoed(): 'close' | 'refresh' {
    if (this.replacement !== 'reloading') return 'close'
    this.replacement = 'idle'
    return 'refresh'
  }

  /** A new document took the place of the previous one. */
  onCommitted(): void {
    this.announced = false
    if (this.replacement === 'reloading') this.replacement = 'idle'
  }

  onLoadStopped(): void {
    if (this.replacement === 'waiting') this.reload()
    else if (this.replacement === 'reloading') {
      // It failed or its renderer crashed, and the window is empty. Whoever asks next may try again.
      this.announced = false
      this.replacement = 'idle'
    }
  }

  /** The renderer process is gone, and with it any document it had. */
  onProcessGone(options: { restart: boolean }): void {
    this.announced = false
    if (options.restart) this.replace()
  }

  /** The document says that it can receive messages. Refused to one that was already replaced. */
  onReady(documentToken: string | null): boolean {
    if (!this.window || documentToken === null) return false
    if (documentToken !== this.window.documentToken()) return false
    this.announced = true
    return true
  }

  /** A message to a document that is about to be replaced would be lost. */
  isReady(): boolean {
    return this.announced && !this.isBeingReplaced()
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
    return this.isLeaving() || (this.replacement !== 'idle' && !this.mayStay)
  }

  private begin(): void {
    if (!this.window || this.replacement !== 'idle') return
    if (this.window.isLoading()) this.replacement = 'waiting'
    else this.reload()
  }

  private reload(): void {
    this.replacement = 'reloading'
    this.window?.reload()
  }

  private reset(): void {
    this.replacement = 'idle'
    this.announced = false
  }
}

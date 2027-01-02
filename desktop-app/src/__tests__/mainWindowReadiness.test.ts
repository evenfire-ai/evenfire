import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { MainWindowDocument } from '../mainWindowDocument.js'
import { wireMainWindowRendererReadiness } from '../mainWindowReadiness.js'

/**
 * The window as Electron 44 reports it: a load ends with `did-stop-loading`, which comes after the
 * `did-navigate` of its document, and before `render-process-gone` when a crash cut it short.
 */
class FakeWindow {
  readonly webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false })
  private documentName = 'document-0'
  private count = 0
  private loading = false
  reloads = 0
  /** Whether its document refuses to unload. The load of a reload that it stops ends at once. */
  vetoes = false
  readonly replaceable = {
    isLoading: () => this.loading,
    reload: () => {
      this.reloads += 1
      let allowed = !this.vetoes
      if (this.vetoes)
        this.webContents.emit('will-prevent-unload', { preventDefault: () => (allowed = true) })
      if (!allowed) return this.stop()
      this.loading = true
    },
    documentToken: () => this.documentName,
  }

  startLoad() {
    this.loading = true
  }
  commit() {
    this.count += 1
    this.documentName = `document-${this.count}`
    this.webContents.emit('did-navigate')
    return this.documentName
  }
  stop() {
    this.loading = false
    this.webContents.emit('did-stop-loading')
  }
  crash(reason = 'crashed') {
    this.webContents.emit('render-process-gone', {}, { reason })
  }
}

function open({ isCurrentWindow = () => true } = {}) {
  const window = new FakeWindow()
  const document = new MainWindowDocument()
  document.attach(window.replaceable)
  const closeSandboxUi = vi.fn(async () => undefined)
  const onUnloadVetoed = vi.fn()
  wireMainWindowRendererReadiness({
    webContents: window.webContents as never,
    isCurrentWindow,
    document,
    onUnloadVetoed,
    sandboxUi: { closeSandboxUi },
  })
  return { window, document, closeSandboxUi, onUnloadVetoed }
}

/** A window whose first document is loaded and said that it can receive messages. */
function openReady() {
  const opened = open()
  opened.window.startLoad()
  const token = opened.window.commit()
  opened.window.stop()
  expect(opened.document.onReady(token)).toBe(true)
  expect(opened.document.isReady()).toBe(true)
  return { ...opened, token }
}

describe('the document of the main window', () => {
  it('is not ready once another took its place, until that one says so', () => {
    const { window, document, token } = openReady()
    window.startLoad()
    expect(document.isReady()).toBe(true)
    const next = window.commit()
    expect(document.isReady()).toBe(false)
    // A late message of the one before says nothing of this one.
    expect(document.onReady(token)).toBe(false)
    expect(document.onReady(null)).toBe(false)
    expect(document.isReady()).toBe(false)
    expect(document.onReady(next)).toBe(true)
    expect(window.reloads).toBe(0)
  })

  it('is reloaded after a crash, and is ready again when the new one says so', () => {
    const { window, document, token } = openReady()
    window.crash()
    expect(document.isReady()).toBe(false)
    expect(window.reloads).toBe(1)
    document.onReady(token)
    expect(document.isReady()).toBe(false)
    const next = window.commit()
    window.stop()
    expect(document.onReady(next)).toBe(true)
    expect(window.reloads).toBe(1)
  })

  it('waits for a load that is running before it is reloaded', () => {
    const { window, document } = open()
    window.startLoad()
    window.crash()
    expect(window.reloads).toBe(0)
    // Its load goes on in another process, but this document is to be replaced.
    const passing = window.commit()
    document.onReady(passing)
    expect(document.isReady()).toBe(false)
    window.stop()
    expect(window.reloads).toBe(1)
    const next = window.commit()
    window.stop()
    expect(document.onReady(next)).toBe(true)
    expect(window.reloads).toBe(1)
  })

  it.each([
    ['while a load runs', true],
    ['with nothing loading', false],
  ])('has one replacement pending however many ask, %s', (_when, loading) => {
    const { window, document } = openReady()
    if (loading) window.startLoad()
    document.replace()
    document.replace()
    if (loading) window.stop()
    document.replace()
    expect(window.reloads).toBe(1)
    const next = window.commit()
    window.stop()
    expect(document.onReady(next)).toBe(true)
    expect(window.reloads).toBe(1)
  })

  it('is not ready from the moment its replacement is asked for', () => {
    const waiting = openReady()
    waiting.window.startLoad()
    waiting.document.replace()
    expect(waiting.document.isReady()).toBe(false)
    const reloading = openReady()
    reloading.document.replace()
    expect(reloading.document.isReady()).toBe(false)
  })

  it('is replaced although it refuses to unload, and only then is it not asked', () => {
    const { window, document, onUnloadVetoed } = openReady()
    window.vetoes = true
    const preventDefault = vi.fn()
    window.webContents.emit('will-prevent-unload', { preventDefault })
    expect(preventDefault).not.toHaveBeenCalled()
    expect(onUnloadVetoed).toHaveBeenCalledOnce()

    document.replace()
    expect(onUnloadVetoed).toHaveBeenCalledOnce()
    expect(window.replaceable.isLoading()).toBe(true)
    const next = window.commit()
    window.stop()
    expect(document.onReady(next)).toBe(true)
  })

  it('is not asked either while an exit is under way, and is asked again if it does not happen', () => {
    const { window, document, onUnloadVetoed } = openReady()
    window.vetoes = true
    const closes = () => {
      const preventDefault = vi.fn()
      window.webContents.emit('will-prevent-unload', { preventDefault })
      return preventDefault.mock.calls.length > 0
    }
    const exit = document.beginExit()
    expect(closes()).toBe(true)
    exit.calledOff()
    expect(closes()).toBe(false)
    expect(onUnloadVetoed.mock.calls).toEqual([['close']])
    // Over, with its reload waiting for a load to stop.
    window.startLoad()
    document.beginExit().done()
    expect(closes()).toBe(true)
  })

  it('may refuse a refresh, and is then ready again, also if it only started meanwhile', () => {
    const { window, document, onUnloadVetoed } = openReady()
    window.vetoes = true
    document.refresh()
    expect(onUnloadVetoed).toHaveBeenLastCalledWith('refresh')
    expect([document.isReady(), document.isBeingReplaced()]).toEqual([true, false])

    const starting = open()
    starting.window.startLoad()
    const token = starting.window.commit()
    starting.document.refresh()
    starting.window.vetoes = true
    starting.document.onReady(token)
    expect(starting.document.isReady()).toBe(false)
    starting.window.stop()
    expect(starting.onUnloadVetoed).toHaveBeenLastCalledWith('refresh')
    expect(starting.document.isReady()).toBe(true)
  })

  it('may not refuse once somebody else needs it gone, and takes a refresh without unsaved text', () => {
    const { window, document, onUnloadVetoed } = openReady()
    window.startLoad()
    document.refresh()
    document.replace()
    window.vetoes = true
    window.stop()
    expect(onUnloadVetoed).not.toHaveBeenCalled()
    expect(window.reloads).toBe(1)
    window.commit()
    window.stop()

    window.vetoes = false
    document.refresh()
    document.refresh()
    expect(window.reloads).toBe(2)
    const next = window.commit()
    window.stop()
    expect(document.onReady(next)).toBe(true)
    expect(document.isReady()).toBe(true)
  })

  it('is reloaded again when its reload crashed or failed', () => {
    const { window, document } = openReady()
    document.replace()
    window.stop()
    window.crash()
    expect(window.reloads).toBe(2)
    window.stop()
    expect(document.isReady()).toBe(false)
    document.replace()
    expect(window.reloads).toBe(3)
  })

  it('is not reloaded after a clean exit, nor for a window that is no longer the main one', () => {
    const exited = openReady()
    exited.window.crash('clean-exit')
    expect(exited.document.isReady()).toBe(false)
    expect(exited.window.reloads).toBe(0)

    const obsolete = open({ isCurrentWindow: () => false })
    obsolete.window.crash()
    obsolete.window.commit()
    obsolete.window.stop()
    expect(obsolete.window.reloads).toBe(0)
  })

  it('goes with its window, and an old window takes nothing from the new one', () => {
    const { window, document, token } = openReady()
    const next = new FakeWindow()
    document.attach(next.replaceable)
    expect(document.isReady()).toBe(false)
    expect(document.onReady(token)).toBe(false)
    const shown = next.commit()
    expect(document.onReady(shown)).toBe(true)
    document.detach(window.replaceable)
    expect(document.isReady()).toBe(true)
    document.detach(next.replaceable)
    expect(document.isReady()).toBe(false)
    document.replace()
    expect([window.reloads, next.reloads]).toEqual([0, 0])
  })
})

describe('the sandbox-ui embed of a replaced renderer', () => {
  it('is closed once per replaced renderer, also after a clean exit', () => {
    const navigated = open()
    navigated.window.commit()
    expect(navigated.closeSandboxUi).toHaveBeenCalledOnce()
    expect(navigated.closeSandboxUi).toHaveBeenCalledWith({ reason: 'renderer_replaced' })

    const exited = open()
    exited.window.crash('clean-exit')
    expect(exited.closeSandboxUi).toHaveBeenCalledOnce()
    expect(exited.closeSandboxUi).toHaveBeenCalledWith({ reason: 'renderer_replaced' })
  })

  it('is left alone while a navigation has not committed, and by an obsolete window', () => {
    const attempted = open()
    attempted.window.webContents.emit('did-start-navigation')
    attempted.window.stop()
    expect(attempted.closeSandboxUi).not.toHaveBeenCalled()

    const obsolete = open({ isCurrentWindow: () => false })
    obsolete.window.commit()
    obsolete.window.crash()
    obsolete.window.crash('clean-exit')
    expect(obsolete.closeSandboxUi).not.toHaveBeenCalled()
  })
})

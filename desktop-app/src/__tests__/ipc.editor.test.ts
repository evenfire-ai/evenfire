import { beforeAll, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => unknown>(),
  showMessageBox: vi.fn(),
}))
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: vi.fn(() => []) },
  Notification: vi.fn(),
  app: { on: vi.fn(), getPath: vi.fn(), getVersion: vi.fn() },
  clipboard: { writeText: vi.fn() },
  dialog: { showSaveDialog: vi.fn(), showMessageBox: electron.showMessageBox },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (event: unknown, payload: unknown) => unknown) =>
      electron.handlers.set(channel, handler)
    ),
    on: vi.fn(),
    removeHandler: vi.fn(),
  },
}))
vi.mock('../appService.js', () => ({ AppService: class {} }))

const sender = {
  mainFrame: { frameToken: 'fixture-frame' },
  isDestroyed: () => false,
  isCrashed: () => false,
  once: vi.fn(),
  off: vi.fn(),
}
const win = { webContents: sender, isDestroyed: () => false }
const save = vi.fn(async (_payload: unknown, current: () => boolean) => ({ current }))
const resolve = vi.fn(async (_payload: unknown, current: () => boolean) => ({ current }))
const read = vi.fn(async (_payload: unknown, current: () => boolean) => ({ current }))
let guard: (event: unknown, payload: unknown) => unknown
beforeAll(async () => {
  const { registerEditorIpcHandlers } = await import('../ipc.js')
  registerEditorIpcHandlers(
    { saveEditorFile: save, resolveEditorCandidate: resolve, readEditorFile: read } as never,
    () => win as never
  )
  guard = electron.handlers.get('gfs:editorSave')!
})

describe('editor trusted document IPC', () => {
  it('keeps the ordinary resolve response and opts into evidence on the same IPC channel', async () => {
    const { registerGfsResolveHandler } = await import('../ipc.js')
    const legacyResolve = vi.fn(async () => ({ name: 'fixture' }))
    const editorResolve = vi.fn(
      async (_uri: string, _workspace: unknown, current: () => boolean) => ({ current })
    )
    registerGfsResolveHandler(
      { resolveGfsUri: legacyResolve, resolveGfsUriWithEditorEvidence: editorResolve } as never,
      () => win as never
    )
    const handler = electron.handlers.get('gfs:resolve')!
    const event = {
      sender,
      senderFrame: { url: 'file:///fixture/index.html', frameToken: 'fixture-frame' },
    }
    expect(await handler(event, { uri: 'fixture-uri' })).toEqual({ name: 'fixture' })
    const result = (await handler(event, {
      uri: 'fixture-uri',
      editorWorkspace: { fixture: true },
    })) as { current: () => boolean }
    expect(legacyResolve).toHaveBeenCalledOnce()
    expect(editorResolve).toHaveBeenCalledOnce()
    expect(result.current()).toBe(true)
    sender.mainFrame.frameToken = 'replacement-frame'
    expect(result.current()).toBe(false)
    sender.mainFrame.frameToken = 'fixture-frame'
    const subframe = {
      sender,
      senderFrame: { url: 'file:///fixture/index.html', frameToken: 'other-frame' },
    }
    const subframeResult = (await handler(subframe, {
      uri: 'fixture-uri',
      editorWorkspace: { fixture: true },
    })) as { current: () => boolean }
    expect(subframeResult.current()).toBe(false)
  })

  it('accepts the owning main frame and fences a later document replacement', async () => {
    const event = {
      sender,
      senderFrame: { url: 'file:///fixture/index.html', frameToken: 'fixture-frame' },
    }
    const result = (await guard(event, { requestId: 'fixture-request' })) as {
      current: () => boolean
    }
    expect(save).toHaveBeenCalledOnce()
    expect(result.current()).toBe(true)
    sender.mainFrame.frameToken = 'replacement-frame'
    expect(result.current()).toBe(false)
    sender.mainFrame.frameToken = 'fixture-frame'
  })

  it('presents a generic parented close prompt and aborts its exact native signal', async () => {
    let finish!: (value: { response: number }) => void
    electron.showMessageBox.mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve
      })
    )
    const event = {
      sender,
      senderFrame: { url: 'file:///fixture/index.html', frameToken: 'fixture-frame' },
    }
    const show = electron.handlers.get('editor:closePrompt')!
    const cancel = electron.handlers.get('editor:cancelClosePrompt')!
    const pending = show(event, {
      promptId: '01234567-89ab-cdef-0123-456789abcdef',
    }) as Promise<unknown>
    const [parent, options] = electron.showMessageBox.mock.calls.at(-1)!
    expect(parent).toBe(win)
    expect(options.message).toBe('Resolve editor work before closing Evenfire.')
    expect(options.detail).not.toMatch(/note\.md|resource|private/i)
    expect(options.signal).toBeInstanceOf(AbortSignal)
    expect(await cancel(event, { promptId: '01234567-89ab-cdef-0123-456789abcdef' })).toBe(true)
    expect(options.signal.aborted).toBe(true)
    finish({ response: 1 })
    expect(await pending).toEqual({ kind: 'cancelled' })
  })

  it.each([
    ['gfs:editorResolve', resolve],
    ['gfs:editorRead', read],
  ] as const)('applies the same document fence to %s', async (channel, operation) => {
    const event = {
      sender,
      senderFrame: { url: 'file:///fixture/index.html', frameToken: 'fixture-frame' },
    }
    const handler = electron.handlers.get(channel)!
    const result = (await handler(event, { requestId: 'fixture-request' })) as {
      current: () => boolean
    }
    expect(operation).toHaveBeenCalledOnce()
    expect(result.current()).toBe(true)
    sender.mainFrame.frameToken = 'replacement-frame'
    expect(result.current()).toBe(false)
    sender.mainFrame.frameToken = 'fixture-frame'
  })

  it('rejects untrusted and crashed documents before reaching the service', async () => {
    save.mockClear()
    const event = {
      sender,
      senderFrame: { url: 'https://evil.example/', frameToken: 'fixture-frame' },
    }
    await expect(guard(event, {})).rejects.toThrow('Untrusted IPC sender')
    const trusted = {
      ...event,
      senderFrame: { ...event.senderFrame, url: 'file:///fixture/index.html' },
    }
    sender.isCrashed = () => true
    try {
      await expect(guard(trusted, {})).resolves.toEqual({ kind: 'no_launch' })
      expect(save).not.toHaveBeenCalled()
    } finally {
      sender.isCrashed = () => false
    }
  })

  it('rejects a subframe or another window before reaching the service', async () => {
    save.mockClear()
    const subframe = {
      sender,
      senderFrame: { url: 'file:///fixture/index.html', frameToken: 'other-frame' },
    }
    const other = { ...sender, mainFrame: { frameToken: 'fixture-frame' } }
    const otherWindow = {
      sender: other,
      senderFrame: { url: 'file:///fixture/index.html', frameToken: 'fixture-frame' },
    }
    await expect(guard(subframe, {})).resolves.toEqual({ kind: 'no_launch' })
    await expect(guard(otherWindow, {})).resolves.toEqual({ kind: 'no_launch' })
    expect(save).not.toHaveBeenCalled()
  })
})

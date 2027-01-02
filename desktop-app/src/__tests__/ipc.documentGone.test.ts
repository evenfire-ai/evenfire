/**
 * What a document of the main window left open in main, once that document is gone. Real handlers,
 * real AppService, real archives on the disk; only Electron and the servers are doubles.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { cleanupNativeCommitTestHarness } from '../../testSupport/appService.nativeCommitTestHarness.js'
import { FakeWebContents } from '../../testSupport/gfsWatch/fakeWebContents.js'
import { type AppSession, createAppSession } from '../../testSupport/session/appServiceSession.js'

type Handler = (event: unknown, payload?: unknown) => Promise<Record<string, string>>

const handlers = new Map<string, Handler>()
const invoke = (event: unknown, channel: string, payload: unknown = {}) =>
  handlers.get(channel)!(event, payload)

let session: AppSession
let tempDir: string
const { TMPDIR } = process.env

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  tempDir = await mkdtemp(path.join(tmpdir(), 'evenfire-document-gone-'))
  session = await createAppSession()
  await session.signIn()
  vi.doMock('electron', () => ({
    BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: () => [] },
    Notification: vi.fn(),
    app: { on: vi.fn(), getPath: () => tempDir, getVersion: vi.fn(), isReady: () => false },
    clipboard: { writeText: vi.fn() },
    dialog: { showSaveDialog: vi.fn() },
    ipcMain: {
      handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
      on: vi.fn(),
    },
  }))
  const { registerIpcHandlers } = await import('../ipc.js')
  registerIpcHandlers(session.app, () => session.app.logout())
  process.env.TMPDIR = tempDir
})

afterEach(async () => {
  if (TMPDIR === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = TMPDIR
  await session.app.logout()
  handlers.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await cleanupNativeCommitTestHarness()
  await rm(tempDir, { recursive: true, force: true })
})

const archives = async () => (await readdir(tempDir)).filter(name => name.endsWith('.part')).length

const agent = { hostRef: 'agent-1', hostRefs: ['agent-1'], taskId: 'task-1' }
async function openStreams(window: FakeWebContents) {
  const event = window.ipcEvent()
  const start = async (channel: string, payload?: unknown) =>
    (await invoke(event, channel, payload)).streamId!
  const [notifications, status, activity, progress] = [
    await start('notifications:streamStart'),
    await start('rpc:hostStatusStreamStart', agent),
    await start('rpc:hostActivityStreamStart', agent),
    await start('rpc:taskProgressStreamStart', agent),
  ]
  /** Main refuses to stop for a stranger a stream that is open, and has nothing to say of one that is not. */
  const stranger = -1
  return () => ({
    notifications: !session.app.stopWorkflowNotificationStream(notifications, stranger),
    status: !session.app.stopHostStatusStream(status, stranger),
    activity: !session.app.stopHostActivityStream(activity, stranger),
    progress: !session.app.stopTaskProgressStream(progress, stranger),
  })
}
const all = (open: boolean) => ({
  notifications: open,
  status: open,
  activity: open,
  progress: open,
})

const ends: Array<[string, (window: FakeWebContents) => void]> = [
  ['is replaced', window => window.reload()],
  ['crashes', window => window.crash()],
  ['fails to be replaced', window => window.failedReload()],
  ['goes with its window', window => window.destroy()],
]

describe('a document of the window', () => {
  it.each(ends)('leaves no stream open when it %s', async (_how, end) => {
    const window = new FakeWebContents(7)
    const open = await openStreams(window)
    expect(open()).toEqual(all(true))

    end(window)

    expect(open()).toEqual(all(false))
  })

  it.each([
    ['notifications:streamStart', 'stopWorkflowNotificationStream'],
    ['rpc:hostStatusStreamStart', 'stopHostStatusStream'],
    ['rpc:hostActivityStreamStart', 'stopHostActivityStream'],
    ['rpc:taskProgressStreamStart', 'stopTaskProgressStream'],
  ] as const)('leaves no stream open when all it asked for was %s', async (channel, stop) => {
    const window = new FakeWebContents(7)
    const { streamId } = await invoke(window.ipcEvent(), channel, agent)
    const isOpen = () => !session.app[stop](streamId!, -1)
    expect(isOpen()).toBe(true)

    window.reload()

    expect(isOpen()).toBe(false)
  })

  it.each(ends)('leaves no archive and no slot taken when it %s', async (_how, end) => {
    const window = new FakeWebContents(7)
    const started = [
      await invoke(window.ipcEvent(), 'gfs:zipStream:start'),
      await invoke(window.ipcEvent(), 'gfs:zipStream:start'),
    ]
    expect(started).toHaveLength(2)
    await expect(invoke(window.ipcEvent(), 'gfs:zipStream:start')).rejects.toThrow('too many')
    expect(await archives()).toBe(2)

    end(window)

    expect(await archives()).toBe(0)
    const next = new FakeWebContents(8)
    const { jobId } = await invoke(next.ipcEvent(), 'gfs:zipStream:start')
    await invoke(next.ipcEvent(), 'gfs:zipStream:abort', { jobId })
  })

  it.each([undefined, 'request-1'])(
    'ends the transfer to its archive (request %s)',
    async requestId => {
      const window = new FakeWebContents(7)
      const { jobId } = await invoke(window.ipcEvent(), 'gfs:zipStream:start')
      const signals: Array<AbortSignal | undefined> = []
      vi.spyOn(session.app, 'downloadGfsUriInto').mockImplementation((_uri, _max, signal) => {
        signals.push(signal)
        return new Promise((_, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason))
        )
      })
      const payload = { jobId, name: 'a.txt', uri: 'gfs://main/a', maxBytes: 10, requestId }
      const outcome = invoke(window.ipcEvent(), 'gfs:zipStream:appendFromUri', payload).catch(
        (error: Error) => error.message
      )
      await vi.waitFor(() => expect(signals).toHaveLength(1))

      window.reload()

      expect(signals[0]?.aborted).toBe(true)
      expect(await outcome).toBe('The ZIP job was destroyed')
    }
  )

  it('keeps what it opened while it lives, also when a load of a frame ends', async () => {
    const window = new FakeWebContents(7)
    const open = await openStreams(window)
    const { jobId } = await invoke(window.ipcEvent(), 'gfs:zipStream:start')

    window.emit('did-stop-loading')

    expect(open()).toEqual(all(true))
    expect(await archives()).toBe(1)
    await invoke(window.ipcEvent(), 'gfs:zipStream:abort', { jobId })
  })

  it('does not take with it what the next one opened after a crash', async () => {
    const window = new FakeWebContents(7)
    await openStreams(window)
    window.crash()
    window.reload()
    const open = await openStreams(window)
    window.emit('did-stop-loading')
    expect(open()).toEqual(all(true))
    window.reload()
    expect(open()).toEqual(all(false))
    for (const event of ['did-navigate', 'did-stop-loading', 'render-process-gone', 'destroyed'])
      expect(window.listenerCount(event)).toBe(0)
  })

  it('does not let another document of its window drive its archive', async () => {
    const window = new FakeWebContents(7)
    const { jobId } = await invoke(window.ipcEvent(), 'gfs:zipStream:start')
    await expect(
      invoke(window.ipcEvent('another-document'), 'gfs:zipStream:abort', { jobId })
    ).rejects.toThrow('belongs to another document')
    expect(await archives()).toBe(1)
    window.reload()
  })
})

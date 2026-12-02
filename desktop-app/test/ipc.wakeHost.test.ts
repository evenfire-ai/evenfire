import { beforeEach, describe, expect, it, vi } from 'vitest'
import { registerIpcHandlers } from '../src/ipc.js'

const testState = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const ipcMainMock = {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    }),
    // The real ipcMain also carries event listeners (gfs:abort); registration
    // must not depend on them being exercised.
    on: vi.fn(),
  }
  return { handlers, ipcMainMock }
})

vi.mock('electron', () => ({
  ipcMain: testState.ipcMainMock,
  app: { getPath: () => '/tmp/evenfire-test-wake' },
}))

function makeTrustedEvent(senderId = 77) {
  return {
    senderFrame: { url: 'file:///index.html' },
    sender: { id: senderId, send: vi.fn(), once: vi.fn() },
  }
}

describe('ipc rpc:wakeHost / rpc:invalidateWake / rpc:getHostStatus handlers', () => {
  const service = {
    wakeHost: vi.fn(),
    invalidateWake: vi.fn(),
    getHostStatus: vi.fn(),
  }

  beforeEach(() => {
    testState.handlers.clear()
    vi.clearAllMocks()
    registerIpcHandlers(service as never, async () => 0)
  })

  it('rpc:wakeHost forwards sanitized args and passes the result through', async () => {
    service.wakeHost.mockResolvedValue({ status: 'wake-requested', ageMs: 12 })
    const handler = testState.handlers.get('rpc:wakeHost')

    const result = await Promise.resolve(
      handler?.(makeTrustedEvent(), {
        hostRef: '  chatllm  ',
        hostRefs: [' chatllm ', '', 'b'],
        fresh: true,
      })
    )

    expect(service.wakeHost).toHaveBeenCalledWith('chatllm', {
      fresh: true,
      hostRefs: ['chatllm', 'b'],
    })
    expect(result).toEqual({ status: 'wake-requested', ageMs: 12 })
  })

  it('rpc:wakeHost treats anything but a literal true as not fresh', async () => {
    const handler = testState.handlers.get('rpc:wakeHost')
    await Promise.resolve(handler?.(makeTrustedEvent(), { hostRef: 'chatllm', fresh: 'yes' }))
    expect(service.wakeHost).toHaveBeenCalledWith('chatllm', { fresh: false, hostRefs: undefined })
  })

  it('rpc:invalidateWake forwards the sanitized host', async () => {
    const handler = testState.handlers.get('rpc:invalidateWake')
    await Promise.resolve(handler?.(makeTrustedEvent(), { hostRef: ' chatllm ' }))
    expect(service.invalidateWake).toHaveBeenCalledWith('chatllm')
  })

  it('rpc:getHostStatus forwards a positive probe deadline', async () => {
    const handler = testState.handlers.get('rpc:getHostStatus')
    await Promise.resolve(handler?.(makeTrustedEvent(), { hostRef: 'h', timeoutMs: 10_000 }))
    await Promise.resolve(handler?.(makeTrustedEvent(), { hostRef: 'h', timeoutMs: 1e9 }))
    await Promise.resolve(handler?.(makeTrustedEvent(), { hostRef: 'h', timeoutMs: -5 }))
    await Promise.resolve(handler?.(makeTrustedEvent(), { hostRef: 'h' }))
    expect(service.getHostStatus.mock.calls).toEqual([
      ['h', undefined, { timeoutMs: 10_000 }],
      ['h', undefined, { timeoutMs: 1e9 }],
      ['h', undefined],
      ['h', undefined],
    ])
  })

  it.each(['rpc:wakeHost', 'rpc:invalidateWake'])(
    '%s rejects an untrusted sender',
    async channel => {
      const handler = testState.handlers.get(channel)
      await expect(
        Promise.resolve(
          handler?.(
            {
              senderFrame: { url: 'https://evil.example.com' },
              sender: { id: 1, send: vi.fn(), once: vi.fn() },
            },
            { hostRef: 'chatllm' }
          )
        )
      ).rejects.toThrow('Untrusted IPC sender')
      expect(service.wakeHost).not.toHaveBeenCalled()
      expect(service.invalidateWake).not.toHaveBeenCalled()
    }
  )

  it.each(['rpc:wakeHost', 'rpc:invalidateWake'])('%s rejects a missing hostRef', async channel => {
    const handler = testState.handlers.get(channel)
    await expect(
      Promise.resolve(handler?.(makeTrustedEvent(), { hostRef: '   ' }))
    ).rejects.toThrow('hostRef is required')
  })
})
